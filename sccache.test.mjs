import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDirectoryLink } from "./filesystem.mjs";
import { finish, setup } from "./sccache/run.mjs";

const endpoint = "https://ci-cache.internal.home.zachlangbert.com";
const xml = `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult><Credentials>
    <AccessKeyId>test-key</AccessKeyId><SecretAccessKey>test-secret+/=</SecretAccessKey>
    <SessionToken>test-session</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration>
  </Credentials></AssumeRoleWithWebIdentityResult>
</AssumeRoleWithWebIdentityResponse>`;

function job(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ci-sccache-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = {
    INPUT_PROJECT: "example",
    RUNNER_TEMP: tmp,
    GITHUB_RUN_ID: "4455", GITHUB_RUN_ATTEMPT: "2",
    GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
    GITHUB_STATE: path.join(tmp, "state"), GITHUB_ENV: path.join(tmp, "env"),
    GITHUB_STEP_SUMMARY: path.join(tmp, "summary"),
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://issuer.example/job?api-version=2",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test-runner",
    SCCACHE_PATH: path.join(tmp, "tools", "sccache"),
    SCCACHE_GHA_ENABLED: "true", AWS_PROFILE: "unrelated",
  };
  const fetch = t.mock.method(globalThis, "fetch", async (_, options) =>
    options.method === "POST" ? new Response(xml) : Response.json({ value: "test-oidc" }));
  const spawn = t.mock.method(childProcess, "spawnSync", () => ({ status: 0 }));
  const log = t.mock.method(console, "log", () => {});
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const child = (call = 0) => spawn.mock.calls[call].arguments[2].env;
  const mockStats = (json, report) => spawn.mock.mockImplementation((_, [command]) => ({
    status: 0, stdout: command === "--stop-server" ? report : json,
  }));
  const post = () => finish({ ...env, STATE_mode: read(env.GITHUB_STATE).trim().split("=")[1] });
  t.after(() => {
    const outputs = [read(env.GITHUB_ENV), read(env.GITHUB_STATE), read(env.GITHUB_STEP_SUMMARY),
      ...log.mock.calls.map(c => c.arguments.join(" ")), ...spawn.mock.calls.map(c => c.arguments[1].join(" "))];
    assert.doesNotMatch(outputs.join("\n"), /test-(?:key|secret|session|runner|oidc)|AWS_/);
  });
  return { env, tmp, fetch, spawn, log, child, read, mockStats, post };
}

test("main exchanges the job identity for a one-hour writer session scoped to the daemon", async (t) => {
  const { env, tmp, fetch, spawn, child, read } = job(t);
  env.RUNS_ON_STICKYDISK_DIR = path.join(tmp, "disk");
  fs.mkdirSync(env.RUNS_ON_STICKYDISK_DIR);
  env.RUNS_ON_STICKYDISK_READY_FILE = path.join(tmp, "disk", ".ready");
  fs.writeFileSync(env.RUNS_ON_STICKYDISK_READY_FILE, "");
  await setup(env);

  const [[issuer, auth], [sts, request]] = fetch.mock.calls.map(c => c.arguments);
  assert.equal(issuer.searchParams.get("audience"), endpoint);
  assert.equal(issuer.searchParams.get("api-version"), "2");
  assert.equal(auth.headers.Authorization, "Bearer test-runner");
  assert.equal(auth.redirect, "error");
  assert.equal(sts, endpoint + "/?Action=AssumeRoleWithWebIdentity");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.deepEqual(Object.fromEntries(request.body), {
    Version: "2011-06-15", RoleArn: "arn:aws:iam::role/ci-cache-example-writer",
    RoleSessionName: "ci-4455-2", DurationSeconds: "3600", WebIdentityToken: "test-oidc",
  });
  assert.deepEqual(spawn.mock.calls[0].arguments.slice(0, 2), [env.SCCACHE_PATH, ["--start-server"]]);
  const server = child();
  assert.equal(server.AWS_ACCESS_KEY_ID, "test-key");
  assert.equal(server.AWS_SECRET_ACCESS_KEY, "test-secret+/=");
  assert.equal(server.AWS_SESSION_TOKEN, "test-session");
  assert.equal(server.AWS_PROFILE, undefined);
  assert.equal(server.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
  assert.equal(server.SCCACHE_DIR, path.join(tmp, "disk", "cache", "sccache"));
  assert.equal(server.SCCACHE_CACHE_SIZE, "4G");
  assert.equal(server.SCCACHE_MULTILEVEL_CHAIN, "disk,s3");
  assert.equal(server.SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY, "l0");
  assert.equal(server.SCCACHE_ENDPOINT, endpoint);
  assert.equal(server.SCCACHE_BUCKET, "ci-cache-example");
  assert.equal(server.SCCACHE_S3_KEY_PREFIX, "sccache/");
  assert.equal(server.SCCACHE_S3_RW_MODE, "READ_WRITE");
  assert.match(read(env.GITHUB_ENV), /SCCACHE_MULTILEVEL_CHAIN=disk\n/);
  assert.equal(read(env.GITHUB_STATE), "mode=writer\n");
});

test("a PR with a main ref gets a reader, local writes and per-tier statistics without a sticky disk", async (t) => {
  const { env, tmp, child, fetch, spawn, post, read, mockStats } = job(t);
  env.GITHUB_EVENT_NAME = "pull_request";
  env.INPUT_LOCAL_SIZE = "512M";
  await setup(env);
  assert.equal(fetch.mock.calls[1].arguments[1].body.get("RoleArn"), "arn:aws:iam::role/ci-cache-example-reader");
  assert.equal(child().SCCACHE_S3_RW_MODE, "READ_ONLY");
  assert.equal(child().SCCACHE_CACHE_SIZE, "512M");
  assert.equal(path.dirname(child().SCCACHE_DIR), tmp);
  const report = "Cache hits (Rust)    3\n  L1 (s3) hits    1\nCache size    42 MiB\nMax cache size    512 MiB\n";
  mockStats(JSON.stringify({ stats: { multi_level: [{}, {}] } }), report);
  post();
  const summary = read(env.GITHUB_STEP_SUMMARY);
  assert.match(summary, /<details>.*<summary>sccache \(S3 reader\)<\/summary>/s);
  assert.ok(summary.includes(report));
  assert.match(summary, /<\/details>/);
  assert.deepEqual(spawn.mock.calls.map(c => c.arguments[1][0]), ["--start-server", "--show-adv-stats", "--stop-server"]);
  assert.equal(child(1).AWS_SESSION_TOKEN, undefined);
  assert.equal(child(2).AWS_SESSION_TOKEN, undefined);
});

test("unsupported events, other refs and missing OIDC never request credentials", async (t) => {
  const { env, fetch, child } = job(t);
  for (const [index, override] of [
    { GITHUB_EVENT_NAME: "pull_request_target" }, { GITHUB_EVENT_NAME: "merge_group" },
    { GITHUB_REF: "refs/heads/other" }, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
  ].entries()) {
    await setup({ ...env, ...override });
    assert.equal(child(index).SCCACHE_MULTILEVEL_CHAIN, "disk");
    assert.equal(child(index).SCCACHE_GHA_ENABLED, "false");
    assert.equal(child(index).AWS_PROFILE, undefined);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("failed, unreachable and incomplete exchanges fall back without logging response bodies", async (t) => {
  const { env, child, fetch, log } = job(t);
  for (const [index, response] of [
    () => new Response("test-oidc", { status: 403 }),
    () => { throw new Error("test-secret"); },
    () => new Response(xml.replace("<SessionToken>test-session</SessionToken>", "")),
  ].entries()) {
    fetch.mock.mockImplementationOnce(() => Response.json({ value: "test-oidc" }));
    fetch.mock.mockImplementationOnce(response);
    await setup(env);
    assert.equal(child(index).AWS_ACCESS_KEY_ID, undefined);
    assert.equal(child(index).SCCACHE_MULTILEVEL_CHAIN, "disk");
  }
  assert.equal(log.mock.calls.filter(c => c.arguments[0].startsWith("::warning::")).length, 3);
});

test("unavailable or linked sticky directories fall back to runner temp without following links", async (t) => {
  const { env, tmp, child } = job(t);
  const disk = env.RUNS_ON_STICKYDISK_DIR = path.join(tmp, "disk");
  fs.mkdirSync(disk);
  const unavailable = path.join(tmp, "unavailable");
  fs.writeFileSync(unavailable, "");
  await setup({ ...env, RUNS_ON_STICKYDISK_UNAVAILABLE_FILE: unavailable });
  assert.equal(path.dirname(child().SCCACHE_DIR), tmp);
  assert.deepEqual(fs.readdirSync(disk), []);
  createDirectoryLink(tmp, path.join(disk, "cache"));
  await setup(env);
  assert.equal(path.dirname(child(1).SCCACHE_DIR), tmp);
  assert.ok(!fs.existsSync(path.join(tmp, "sccache")));
});

test("failed remote startup retries locally and reports disk stats without a remote check", async (t) => {
  const { env, spawn, child, post, read } = job(t);
  spawn.mock.mockImplementationOnce(() => ({ status: 1, stderr: "test-secret" }));
  await setup(env);
  assert.equal(child(1).SCCACHE_MULTILEVEL_CHAIN, "disk");
  assert.equal(child(1).AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(read(env.GITHUB_STATE), "mode=disk\n");
  spawn.mock.mockImplementationOnce(() => ({ status: 0, stdout: "Cache size    32 MiB\n" }));
  post();
  assert.deepEqual(spawn.mock.calls.map(c => c.arguments[1][0]), ["--start-server", "--start-server", "--stop-server"]);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /sccache \(disk only\).*Cache size    32 MiB/s);
});

test("a failed shutdown warns without publishing command output", (t) => {
  const { env, spawn, log, read } = job(t);
  spawn.mock.mockImplementationOnce(() => ({ status: 1, stdout: "test-key" }));
  finish({ ...env, STATE_mode: "disk" });
  assert.match(log.mock.calls[0].arguments[0], /^::warning::Could not stop/);
  assert.equal(read(env.GITHUB_STEP_SUMMARY), "");
});

test("post distinguishes failed uploads from a replacement disk-only daemon", (t) => {
  const { env, mockStats, log, read } = job(t);
  for (const multi_level of [[{}, { write_failures: 2 }], [{}]]) {
    mockStats(JSON.stringify({ stats: { multi_level } }), "Cache size    32 MiB\n");
    finish({ ...env, STATE_mode: "writer" });
  }
  const warnings = log.mock.calls.map(c => c.arguments[0]).filter(line => line.startsWith("::warning::"));
  assert.match(warnings[0], /2 objects to S3/);
  assert.match(warnings[1], /only the disk tier/);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /sccache \(S3 writer\)/);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /sccache \(disk only\)/);
});

test("shutdown reports native statistics even when the remote check fails", (t) => {
  const { env, spawn, mockStats, log, read } = job(t);
  mockStats("invalid JSON", "Cache location    <local> & </pre>\n");
  finish({ ...env, STATE_mode: "reader" });
  assert.equal(spawn.mock.calls.at(-1).arguments[1][0], "--stop-server");
  assert.match(log.mock.calls[0].arguments[0], /^::warning::/);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /&lt;local&gt; &amp; &lt;\/pre&gt;/);
});

test("a state file error shuts down the daemon immediately", async (t) => {
  const { env, tmp, spawn } = job(t);
  await assert.rejects(setup({ ...env, GITHUB_STATE: tmp }));
  assert.deepEqual(spawn.mock.calls.map(c => c.arguments[1][0]), ["--start-server", "--stop-server"]);
});

test("invalid inputs and absent sccache fail setup without arming post", async (t) => {
  const { env, fetch, spawn, post } = job(t);
  await assert.rejects(setup({ ...env, INPUT_PROJECT: "../other" }), /project/);
  await assert.rejects(setup({ ...env, INPUT_LOCAL_SIZE: "10GB" }), /local_size/);
  assert.equal(fetch.mock.callCount(), 0);
  spawn.mock.mockImplementation(() => ({ status: null, error: new Error("missing") }));
  await assert.rejects(setup(env), /install sccache/i);
  post();
  assert.equal(spawn.mock.callCount(), 1);
});

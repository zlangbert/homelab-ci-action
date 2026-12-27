// This is the audience and the only endpoint that can receive a GitHub ID token.
const endpoint = "https://ci-cache.internal.home.zachlangbert.com";

function roleForJob(env) {
  if (env.GITHUB_EVENT_NAME === "pull_request") return "reader";
  // In particular, pull_request_target can have the base branch as its ref.
  if (env.GITHUB_REF === "refs/heads/main" && ["push", "workflow_dispatch", "schedule"].includes(env.GITHUB_EVENT_NAME)) {
    return "writer";
  }
  return null;
}

// Keep URLs, response bodies and exception details out of the job log.
async function request(service, url, options) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new AuthError(`${service} returned HTTP ${response.status}`);
  return response;
}

class AuthError extends Error {}

async function credentials(env, roleName) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = env;
  if (!url || !bearer) throw new AuthError("GitHub OIDC unavailable (check id-token: write)");
  const issuer = new URL(url);
  if (issuer.protocol !== "https:") throw new AuthError("Expected an HTTPS GitHub OIDC URL");
  issuer.searchParams.set("audience", endpoint);
  const token = await request("GitHub OIDC", issuer, { headers: { Authorization: `Bearer ${bearer}` } });
  const { value } = await token.json();
  if (typeof value !== "string" || !value) throw new AuthError("GitHub returned no ID token");

  const response = await request("CI cache STS", `${endpoint}/?Action=AssumeRoleWithWebIdentity`, {
    method: "POST",
    body: new URLSearchParams({
      Version: "2011-06-15",
      RoleArn: `arn:aws:iam::role/${roleName}`,
      RoleSessionName: `ci-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
      DurationSeconds: "3600",
      WebIdentityToken: value,
    }),
  });

  // SeaweedFS returns these three opaque, unescaped fields in its STS XML.
  const xml = (await response.text()).match(/<Credentials>([\s\S]*?)<\/Credentials>/)?.[1];
  const field = (tag) => {
    const result = xml?.match(new RegExp(`<${tag}>([^<>&\\s]+)</${tag}>`));
    if (!result) throw new AuthError("Incomplete CI cache credentials");
    return result[1];
  };
  return {
    AWS_ACCESS_KEY_ID: field("AccessKeyId"),
    AWS_SECRET_ACCESS_KEY: field("SecretAccessKey"),
    AWS_SESSION_TOKEN: field("SessionToken"),
  };
}

/** Select a role to request. SeaweedFS verifies the exact GitHub subject and bucket permissions. */
export async function cacheSession(project, env = process.env) {
  // Leave room for ci-cache- and -reader/-writer in the 64-character IAM role name.
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(project ?? "")) {
    throw new Error("Expected project to be a lowercase project slug of up to 48 characters");
  }
  const role = roleForJob(env);
  if (!role) return null;
  const bucket = `ci-cache-${project}`;
  try {
    const aws = await credentials(env, `${bucket}-${role}`);
    return { endpoint, bucket, role, aws };
  } catch (error) {
    const reason = error instanceof AuthError ? error.message : "CI cache authentication failed";
    console.log(`::warning::${reason}. Using disk only.`);
    return null;
  }
}

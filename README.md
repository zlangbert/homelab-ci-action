# Homelab CI Actions

Published from `zlangbert/homelab` (`apps/ci-runners/action/`) to `zlangbert/homelab-ci-action`. Four actions:

- [`checkout/`](#checkout) maps the workspace and runs `actions/checkout`.
- The root action maps the workspace or tool caches onto a macOS, Linux or Windows sticky disk using RunsOn's `sticky_cache` syntax.
  Its post step cleans up selected tool caches as the job user after successful setup.
- [`sccache/`](#sccache) starts sccache with a local disk and a project-scoped remote cache.
- [`prune/`](#prune) prunes unused Cargo build output on any runner, for jobs that use `actions/cache`.

## Checkout

```yaml
jobs:
  macos:
    runs-on: homelab=${{ github.run_id }}/os=macos/arch=arm64/sticky=cargo:80gb
    steps:
      - uses: zlangbert/homelab-ci-action/checkout@v1
      - uses: zlangbert/homelab-ci-action@v1
        with:
          sticky_cache: |
            rustup
            zig
            custom, path=~/.local/bin
```

The label attaches a private disk at boot. Keep the same name and size to reuse an existing
checkout at `_work/<repo>/<repo>` on that disk.

The [composite](checkout/action.yml) uses GitHub.com's [`$/` reference](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsstepsuses)
to run the root action at the same revision before checkout. It then runs pinned
`actions/checkout` with `clean: false` and `persist-credentials: false`. It accepts
`repository`, `ref`, `token`, `fetch-depth`, `fetch-tags`, `lfs`, `submodules` and overrides for
both defaults. It returns `ref` and `commit`. Use `fetch-depth: 0` for full history.
An unavailable disk falls back to an ordinary checkout unless you set `fail_if_unavailable: true`.
With no disk requested, checkout works on the VM.

Only `GITHUB_WORKSPACE` links to the disk. The runner's `_temp`, `_actions`, tool directory
and state stay on the VM. A warm checkout can reuse `.git`, LFS objects, unchanged source
mtimes and ignored files including `target/`. Keep secrets and temporary files outside the
checkout. Use one repository per lineage. Git can overwrite conflicting files and
`actions/checkout` can recreate the checkout if the remote changes.

The `workspace` preset adds the physical checkout path to Git's `safe.directory`
for subsequent steps in this job. This lets Git read a checkout owned by a
previous VM's user, including through a Windows junction. The action appends
to existing `GIT_CONFIG_COUNT` entries via `GITHUB_ENV` and leaves global Git
configuration untouched. Ordinary checkouts without a sticky disk skip this step.

To control checkout separately, use the root action's `workspace` preset alone as the first
step. The action leaves its working directory before replacing the runner's empty directory
with a symlink or Windows junction. It accepts an existing mapping to the same checkout
and refuses to merge a populated workspace or follow links in the restored path.

```yaml
- uses: zlangbert/homelab-ci-action@v1
  with:
    sticky_cache: workspace
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  env:
    GIT_DIR: ${{ github.workspace }}/.git
  with:
    clean: false
    persist-credentials: false
```

Checkout v7 scopes its credential file to the logical Git directory. The composite sets
`GIT_DIR` on that step so Git uses the same path through the workspace link. If you enable
`persist-credentials`, use the same step environment for subsequent authenticated Git commands.

## Sticky cache

| Input | Default | Description |
|---|---|---|
| `sticky_cache` | `""` | Use `workspace` alone before checkout or enter tool presets after checkout, one per line. Choose `rust`/`cargo`, `rust-target`/`cargo-target`, `rustup`, `zig`, `go`, `node`/`npm`, `pnpm`, `bun`, `uv`, `python`/`pip`, `homebrew`/`brew` (macOS and Linux), `xcode`/`spm` (macOS only), or `custom,path=...`. Unsupported platforms skip a preset with a warning. |
| `prune_unused_cargo` | `"true"` | After success or failure, remove unused units from Cargo targets the job used. See [below](#unused-cargo-build-units). |
| `prune_incremental_days` | `"3"` | Remove Cargo incremental session directories older than N days. `0` disables. |
| `toolchain_ttl_days` | `"14"` | Remove `rustup`, `zig` and versioned custom installs unused for N days, keeping the active and last versions. `0` disables. |
| `high_water_pct` | `"80"` | Start reclaiming space from selected caches at this usage percentage. Setup starts 10 points earlier. See [disk pressure](#disk-pressure). `0` disables. |
| `fail_if_unavailable` | `"false"` | Fail the step if the job's sticky disk didn't mount. |

Run tool presets after checkout and before installing tools. The guest provides
`RUNS_ON_STICKYDISK_DIR` and availability markers. The action puts tool caches inside
`cache` under that root. Without a disk, the action skips setup and cleanup.

- Only `rust`/`cargo`, `rust-target`/`cargo-target` and `rustup` enable Cargo markers,
  toolchain change detection and Cargo pruning. A Node-only job manages only its npm cache.
- `rustup` sets `RUSTUP_HOME`, `CARGO_HOME` and adds Cargo's `bin` to the path for subsequent steps.
  The workflow installs its chosen toolchain. Choose `rust` alone for just the registry and Git cache.
- Only `rustup` and `zig` expire their respective toolchain installs. Windows uses
  the image's Zig and only maps its download and build cache. Versioned custom paths
  have their own retention, independent of the language presets.
- With `checkout/`, the checkout and its `target` directory persist by default. Use
  `rust-target` to place compiler output on the sticky disk independently of the checkout.

### Disk pressure

Setup and post first remove Cargo incremental output, then disposable caches from
selected presets. On disks of at least 40 GiB, less than 20 GiB free also triggers cleanup.
If usage still reaches 90% or free space remains below that floor, post can remove the
entire `cache/cargo-target` directory when the job selected `rust-target` or `cargo-target`.

For a workspace or custom target, the action keeps the target directory. It limits
cleanup to the current checkout on the disk or a custom cache mapped by this job.
It checks for Cargo's profile lock before clearing compiler output directories such as
`build` and `deps`. Setting `CARGO_TARGET_DIR` never grants permission to delete a directory tree wholesale.

### Windows

This example assumes the runner image's verified Rustup installer and a checked-in `rust-toolchain.toml`.

```yaml
jobs:
  windows:
    runs-on: homelab=${{ github.run_id }}/os=windows/arch=amd64/sticky=windows-build:100gb
    steps:
      - uses: zlangbert/homelab-ci-action/checkout@v1
      - uses: zlangbert/homelab-ci-action@v1
        with:
          fail_if_unavailable: true
          sticky_cache: |
            rustup
            zig
      - shell: pwsh
        run: |
          $PSNativeCommandUseErrorActionPreference = $true
          if (!(Test-Path "$env:CARGO_HOME\bin\rustup.exe")) {
            & 'C:\ProgramData\CI-Bootstrap\rustup-init.exe' -y --no-modify-path --profile minimal --default-toolchain none
          }
          rustup toolchain install --no-self-update
          cargo test --locked
```

The action uses `S:\CI\cache\cargo`, `S:\CI\cache\rustup` and `S:\CI\cache\zig\cache`.
The Windows image supplies Zig. Directory mappings use junctions so the standard
job user can create them without symlink privileges. Custom paths accept both
`~/sdk` and `~\sdk` on Windows.

### Versioned custom paths

Give a tool a stable install path and pass its exact version to both the cache and the installer. For example,
after resolving the .NET SDK version in a step named `sdk`:

```yaml
- uses: zlangbert/homelab-ci-action@v1
  with:
    sticky_cache: |
      custom, path=~/.local/share/dotnet, version=${{ steps.sdk.outputs.version }}
- uses: actions/setup-dotnet@v6
  env:
    DOTNET_INSTALL_DIR: ~/.local/share/dotnet
  with:
    dotnet-version: ${{ steps.sdk.outputs.version }}
    check-latest: false
```

Each version gets a separate directory on the disk. Switching back reuses the earlier install until the post step
prunes it under `toolchain_ttl_days`. A range such as `10.0.x` would keep all patches together. Paths without
`version=` keep their existing cache and are exempt from this cleanup.

One version applies to every path on its line. Start it with a letter or digit and use only ASCII letters, digits,
dots, underscores, plus signs and hyphens.

### Unused Cargo build units

Cargo never deletes a build unit it has stopped using, so `target/` fills with builds from old flags, toolchains and
dependency versions. The action sets `CARGO_UNSTABLE_MTIME_ON_USE=true`, which makes a nightly cargo touch each unit it
reuses, and the post step removes the units untouched since the job began.

- **Sticky disks keep failed builds.** After successful setup, the post step prunes unused units and orphaned
  incremental directories on `success` or `failure`. Leave `job_status` unset. Cancelled, skipped and unknown
  outcomes skip this pruning. [Disk pressure cleanup](#disk-pressure) runs independently.
- **Early failures.** If lint uses Cargo but fails before tests run, the next job may need to rebuild test
  binaries. Set `prune_unused_cargo: false` to keep unused units on both success and failure.
- **One job shape per `sticky=<name>`.** Jobs that run different cargo commands on the same disk prune each other's
  units. Give them different names, or set `prune_unused_cargo: false`.
- **Evidence of use.** Both actions need a job start time and at least one unit used since then in the target
  directory. They look for a reuse mark on a unit built before the job. A full rebuild can leave no such mark,
  so newly built units also suffice when `cargo --version` reports nightly or dev and the flag is still set.
  Stable Cargo ignores the flag.
- **Toolchain changes.** On a sticky disk, if the active rustup toolchain changes
  from the previous run, the main step also clears dead Cargo compiler output (`build/`, `deps/`, `.fingerprint/`,
  `incremental/`) before the build starts while leaving `target/tmp/` intact.

## sccache

Run [the action](sccache/action.yml) once per job after installing sccache
and before any compiles. The workflow supplies its own Rust toolchain.
Keep compiler selection in the workflow so other languages can use the same
action. Remove any `SCCACHE_GHA_*` settings. Disable Mozilla's post-job
annotations because this action reports both tiers and stops the server first.

```yaml
jobs:
  build:
    permissions:
      contents: read
      id-token: write
    runs-on: homelab=${{ github.run_id }}/os=windows/arch=amd64/cpu=8/ram=8/sticky=windows-build:100gb
    steps:
      - uses: zlangbert/homelab-ci-action/checkout@v1
      # Install the project's toolchain here.
      - uses: mozilla-actions/sccache-action@fc920bf0ec8de6ee65d409111f7ec508035751ba # v0.0.11
        with:
          version: v0.23.0
          disable_annotations: true
      - uses: zlangbert/homelab-ci-action/sccache@v1
        with:
          project: roundhouse
          local_size: 4G
      - run: cargo test --locked
        env:
          RUSTC_WRAPPER: sccache
```

- `project` (required) selects the provisioned `ci-cache-<project>` bucket
  and roles. All platforms use the `sccache/` prefix.
- `local_size` defaults to `4G`. sccache manages eviction under
  `cache/sccache` on a ready sticky disk or under `RUNNER_TEMP` otherwise.
  No sticky preset is required.

A `pull_request` job requests read-only S3 access. Push, scheduled and manual
runs on `refs/heads/main` request read/write access. Other events and refs
use disk only. SeaweedFS authorizes the exact GitHub OIDC subject. Only give
`id-token: write` to jobs allowed to assume the corresponding role. Treat
the whole job as having that access. The one-hour session is passed only
to the sccache daemon and is never persisted or renewed.

Remote access needs HTTPS to `ci-cache.internal.home.zachlangbert.com`.
An unavailable identity or endpoint leaves disk caching enabled. A remote
hit fills the local cache, including on PRs. Remote writes are best effort.
A replacement daemon started mid-job uses disk only. Expand **sccache** in the
job summary for the full native report, including local cache usage and limit,
hit rates by language and tier, timings and reasons a compile was not cacheable.
The post step also logs the report and warns if S3 writes failed or the daemon
lost its remote tier.

## `prune/`

For jobs that keep `target/` in `actions/cache`, this standalone action prunes only while the job is passing,
even if the step uses `if: always()`. Runs on Linux (container jobs too), macOS and Windows.

```yaml
- uses: actions/cache/restore@v4
  # ...
- run: cargo test --workspace --locked
- run: cargo clean --workspace
- uses: zlangbert/homelab-ci-action/prune@v1 # right before the save
- uses: actions/cache/save@v4
  # ...
```

| Input | Default | Description |
|---|---|---|
| `tools` | `cargo` | Only `cargo` so far. |
| `target_dirs` | `CARGO_TARGET_DIR`, or `target` | Target directories, one per line, relative to the workspace. |

Its pre step sets the variable and records the job start, at the beginning of the job and whatever the step's `if:`.
The step outputs `kept` and `pruned`, in build units. Both actions use the same nightly full-rebuild check, so a cargo
command that doesn't see the variable in a job that compiled something has the units it reused pruned.

## Test

```sh
node --test *.test.mjs
```

## Publish

Copy this entire directory (including `checkout/`, `prune/` and `sccache/`) over a checkout of
`zlangbert/homelab-ci-action`. Delete files that are no longer here, commit, tag the release,
and move `v1` to it.

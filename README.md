# Homelab macOS Sticky Cache Action

Published from `zlangbert/homelab` (`apps/macos-runners/action/`) to `zlangbert/homelab-ci-action`. Two actions:

- The root action maps caches onto a `macos-runners` sticky disk, as RunsOn's `runs-on/action@v2` does with
  `sticky_cache`, and prunes the disk in its post step. Without a sticky disk it does nothing.
- [`prune/`](#prune) prunes unused Cargo build output on any runner, for jobs that use `actions/cache`.

## Sticky cache

```yaml
jobs:
  macos:
    runs-on:
      - homelab-macos=${{ github.run_id }}
      - sticky=cargo:80gb:work
    steps:
      - uses: actions/checkout@v4
        with:
          clean: false
      - uses: zlangbert/homelab-ci-action@v1
        with:
          sticky_cache: |
            rustup
            zig
            custom, path=~/.local/bin
```

| Input | Default | Description |
|---|---|---|
| `sticky_cache` | `""` | One per line: `rust`/`cargo`, `rust-target`/`cargo-target`, `rustup`, `zig`, `go`, `node`/`npm`, `pnpm`, `bun`, `uv`, `python`/`pip`, `homebrew`/`brew`, `xcode`/`spm`, or `custom,path=...`. |
| `prune_unused_cargo` | `"true"` | After a job that passed, remove the Cargo build units it didn't use. See [below](#unused-cargo-build-units). |
| `prune_incremental_days` | `"3"` | Remove Cargo incremental session directories older than N days. `0` disables. |
| `toolchain_ttl_days` | `"14"` | Remove `rustup`, `zig` and versioned custom installs unused for N days, keeping the active and last versions. `0` disables. |
| `high_water_pct` | `"80"` | Past this disk usage (or under 20 GiB free), shed caches cheapest-first: incremental directories, then re-downloadable caches, then (at 90%) `target/`. In the main step, triggers 10 points earlier without touching `target/`. `0` disables. |
| `fail_if_unavailable` | `"false"` | Fail the step if the job's sticky disk didn't mount. |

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

- **Nightly only.** A stable cargo ignores the variable, and nothing is pruned.
- **Only after a job that passed**, read from the `job_status` input. Leave it unset.
- **One job shape per `sticky=<name>`.** Jobs that run different cargo commands on the same disk prune each other's
  units. Give them different names, or set `prune_unused_cargo: false`.
- **Full rebuilds on nightly.** After a toolchain, `rustflags`, or core dependency bump where no prior unit carries a
  reuse mark, both the sticky post step and `prune/` still prune superseded units when `cargo --version` is nightly,
  the flag is still set, and the job used at least one unit. On a sticky disk, if the active rustup toolchain changes
  from the previous run, the main step also clears dead Cargo compiler output (`build/`, `deps/`, `.fingerprint/`,
  `incremental/`) before the build starts while leaving `target/tmp/` intact.

## `prune/`

The same pruning for a job that keeps `target/` in `actions/cache`. Runs on Linux (container jobs too), macOS and
Windows.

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
node --test lib.test.mjs
```

## Publish

Copy this directory over a checkout of `zlangbert/homelab-ci-action` (deleting what is no longer here), commit, tag the
release, and move `v1` to it.

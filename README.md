# Homelab macOS Sticky Cache Action

Companion GitHub Action for `macos-runners` that mirrors RunsOn's `runs-on/action@v2` `sticky_cache` contract on macOS runners (using `$GITHUB_ENV`, `$GITHUB_PATH`, and symlinks since macOS has no `mount --bind`).

Published from `zlangbert/homelab` (`apps/macos-runners/action/`) to `zlangbert/homelab-ci-action` so any repository served by the Mac Studio can reference it with `uses: zlangbert/homelab-ci-action@v1`.

## Example

```yaml
jobs:
  macos:
    runs-on:
      - homelab-macos=${{ github.run_id }}
      - cpu=12
      - ram=16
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
      # ... the job's cargo steps ...
      - uses: zlangbert/homelab-ci-action/prune@v1
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `sticky_cache` | `""` | Newline-separated presets (`rust`/`cargo`, `rust-target`/`cargo-target`, `rustup`, `zig`, `go`, `node`/`npm`, `pnpm`, `bun`, `uv`, `python`/`pip`, `homebrew`/`brew`, `xcode`/`spm`) and/or `custom,path=...` entries. |
| `prune_incremental_days` | `"3"` | Prune Cargo `incremental/` session directories older than N days in the post step (`0` disables). |
| `toolchain_ttl_days` | `"14"` | Prune unused `rustup` and `zig` toolchains untouched for N days in the post step (`0` disables). |
| `high_water_pct` | `"80"` | Sticky disk usage threshold (%) that triggers tiered cache shedding in the post step (`0` disables). |
| `fail_if_unavailable` | `"false"` | Fail the step if a sticky disk was requested by the job but failed to mount. |

## Post-Job Maintenance (`post.mjs`)

Before `macos-runners` cleanly unmounts `/Volumes/Sticky` (triggering APFS TRIM), `post.mjs` keeps sticky disks healthy without breaking warm builds:

1. **Incremental session pruning (`prune_incremental_days`, default 3d):** Removes superseded Cargo `target/*/incremental` session directories while leaving `target/*/deps` and `target/*/build` untouched (unchanged dependencies keep old mtimes while still actively linked). Build units are the [`prune` step](#pruning-unused-cargo-build-output-prune)'s job.
2. **Unused toolchain pruning (`toolchain_ttl_days`, default 14d):** Stamps active `rustup` (`rustup show active-toolchain`) and `zig` (`zig version` / `~/.local/bin/zig`) toolchains during the job and prunes toolchains untouched past TTL (never deleting active or sole-remaining toolchains, so multi-toolchain repos stay safe). When a retired `rustup` toolchain is pruned, Cargo `target/` is swept once to drop dead compiler artifacts.
3. **High-water mark safety valve (`high_water_pct`, default 80%):** Checks `fs.statfsSync(stickyDir)`. Below 80% (and ≥ 16 GiB free on disks ≥ 40 GiB), hot caches are left alone. Once crossed, sheds disposable caches cheapest-first until usage drops below `high_water_pct - 5`:
   - **Tier 1:** All Cargo `target/*/incremental` directories
   - **Tier 2:** Re-extractable / re-downloadable caches (`cargo/registry/src`, `zig/cache`, `npm`, `pnpm-store`, `bun`, `uv`, `pip`, `homebrew`, `go`, `xcode`, `cargo/git/checkouts`, `cargo/registry/cache`)
   - **Tier 3 (last resort, ≥ 90% or < 16 GiB free):** Clears Cargo `target/` so the next run takes one clean rebuild instead of failing mid-compile with `ENOSPC` or triggering a full sticky-disk reset.

- Adding `:work` to `sticky=cargo:80gb:work` tells `macos-runners` to symlink `~/actions-runner/_work` onto `/Volumes/Sticky/_work`, preserving source file modification times across runs so Cargo doesn't recompile unchanged workspace crates.
- On GitHub-hosted `macos-latest` runners (`RUNS_ON_STICKYDISK_DIR` unset), the action logs a notice and exits 0 without failing the job.

## Pruning unused Cargo build output (`prune`)

Cargo never deletes a build unit it has stopped using. Every change to `rustflags`, the toolchain, a profile, or a
dependency's version leaves the previous copy of each affected crate in `target/`, so a sticky disk fills with builds
nothing will read again. On a day-old disk measured in December 2026, 3,024 of 5,729 build units and 224 incremental
directories were unused; removing them took it from 56 to 25 GiB used.

`zlangbert/homelab-ci-action/prune` removes what the job didn't use. Add it as the job's last step:

```yaml
      - uses: zlangbert/homelab-ci-action/prune@v1
```

- **How it knows.** The main action exports `CARGO_UNSTABLE_MTIME_ON_USE=true`, which makes a nightly cargo touch
  `fingerprint/<target>` in every build unit it reuses, and records when the job began. `prune` removes each
  `target/**/build/<package>/<hash>/` that carries no mark since then. Of each crate's `incremental/` directories it
  then keeps the most recently written, one per remaining unit of that crate.
- **Last, and on success.** A unit is only "unused" if every cargo command of the job ran, which is why this is a step
  and not part of the post step: a step's default `if: success()` skips it when the job failed or was cancelled part
  way. Give it `if: ${{ !cancelled() }}` only if the cargo steps all run after a failure too.
- **Nightly only.** A stable cargo ignores the variable and marks nothing. `prune` removes nothing unless at least one
  unit built before the job carries a mark from during it, so on stable, and after a build from nothing, it reports
  that it kept everything.
- **One job shape per lineage.** Two jobs that run different cargo commands on the same `sticky=<name>` disk would each
  prune what the other built. Give them different names.
- **Every cargo command must see the variable.** One that runs with a scrubbed environment, or with `cargo +stable`,
  marks nothing, and its units are rebuilt on every run.

The job log says what it did: units kept, units pruned, incremental directories pruned, and free space before and
after. On a warm disk with nothing superseded it prunes nothing. A failure while pruning is logged as a warning and
doesn't fail the job.

## Test

```sh
node --test lib.test.mjs
```

## Publish

Copy this directory, `prune/` included, over a checkout of `zlangbert/homelab-ci-action`, commit, tag the release
(`v1.2.0`), and move `v1` to it. `prune/main.mjs` imports `../lib.mjs`, so the layout has to stay as it is here.

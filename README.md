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

1. **Incremental session pruning (`prune_incremental_days`, default 3d):** Removes superseded Cargo `target/*/incremental` session directories while leaving `target/*/deps` and `target/*/build` untouched (unchanged dependencies keep old mtimes while still actively linked).
2. **Unused toolchain pruning (`toolchain_ttl_days`, default 14d):** Stamps active `rustup` (`rustup show active-toolchain`) and `zig` (`zig version` / `~/.local/bin/zig`) toolchains during the job and prunes toolchains untouched past TTL (never deleting active or sole-remaining toolchains, so multi-toolchain repos stay safe). When a retired `rustup` toolchain is pruned, Cargo `target/` is swept once to drop dead compiler artifacts.
3. **High-water mark safety valve (`high_water_pct`, default 80%):** Checks `fs.statfsSync(stickyDir)`. Below 80% (and ≥ 16 GiB free on disks ≥ 40 GiB), hot caches are left alone. Once crossed, sheds disposable caches cheapest-first until usage drops below `high_water_pct - 5`:
   - **Tier 1:** All Cargo `target/*/incremental` directories
   - **Tier 2:** Re-extractable / re-downloadable caches (`cargo/registry/src`, `zig/cache`, `npm`, `pnpm-store`, `bun`, `uv`, `pip`, `homebrew`, `go`, `xcode`, `cargo/git/checkouts`, `cargo/registry/cache`)
   - **Tier 3 (last resort, ≥ 90% or < 16 GiB free):** Clears Cargo `target/` so the next run takes one clean rebuild instead of failing mid-compile with `ENOSPC` or triggering a full sticky-disk reset.

- Adding `:work` to `sticky=cargo:80gb:work` tells `macos-runners` to symlink `~/actions-runner/_work` onto `/Volumes/Sticky/_work`, preserving source file modification times across runs so Cargo doesn't recompile unchanged workspace crates.
- On GitHub-hosted `macos-latest` runners (`RUNS_ON_STICKYDISK_DIR` unset), the action logs a notice and exits 0 without failing the job.

## Test

```sh
node --test lib.test.mjs
```

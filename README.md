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
            rust
            zig
            homebrew
```

- Adding `:work` to `sticky=cargo:80gb:work` tells `macos-runners` to symlink `~/actions-runner/_work` onto `/Volumes/Sticky/_work`, preserving source file modification times across runs so Cargo doesn't recompile unchanged workspace crates.
- On GitHub-hosted `macos-latest` runners (`RUNS_ON_STICKYDISK_DIR` unset), the action logs a notice and exits 0 without failing the job.
- The `post` step prunes Cargo incremental session directories older than `prune_incremental_days` (default `3`), so APFS TRIM reclaims host NVMe space when the daemon unmounts `/Volumes/Sticky`.

## Test

```sh
node --test lib.test.mjs
```

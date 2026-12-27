import fs from "node:fs";
import path from "node:path";

export function markProfile(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".cargo-lock"), "");
}

// A build unit as cargo lays it out: `built` is when it was compiled, `used` when cargo last marked it.
export function makeUnit(profileDir, pkg, hash, kind, { built, used = built }) {
  markProfile(profileDir);
  const unit = path.join(profileDir, "build", pkg, hash);
  fs.mkdirSync(path.join(unit, "fingerprint"), { recursive: true });
  fs.mkdirSync(path.join(unit, "out"), { recursive: true });
  const json = path.join(unit, "fingerprint", `${kind}.json`);
  const mark = path.join(unit, "fingerprint", kind);
  fs.writeFileSync(json, "{}");
  fs.writeFileSync(mark, "0123456789abcdef");
  fs.writeFileSync(path.join(unit, "out", `lib${pkg}-${hash}.rlib`), "x");
  fs.utimesSync(json, built / 1000, built / 1000);
  fs.utimesSync(mark, used / 1000, used / 1000);
  return unit;
}

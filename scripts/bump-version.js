/**
 * Commit-time version bump.
 *
 * Runs from `.githooks/pre-commit` for every commit after the bootstrap
 * commit and records the next version in package.json, package-lock.json, and
 * VERSION. Pre-1.0 ladder: 0.0.0 -> 0.0.1 ... 0.0.9 -> 0.1.0, each patch line
 * counts to 9 before the minor moves, 0.599.9 -> 1.0.0, then plain patches.
 * Ported from the ai-toolx bump script (CommonJS); this repository is ESM.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function nextVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Invalid version: ${version}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major === 0 && (minor > 599 || patch > 9))
    throw new Error(`Version outside pre-1.0 range: ${version}`);
  if (major === 0 && minor === 0)
    return patch < 9 ? `0.0.${patch + 1}` : "0.1.0";
  if (major === 0) {
    if (minor === 599 && patch === 9) return "1.0.0";
    return patch < 9 ? `0.${minor}.${patch + 1}` : `0.${minor + 1}.0`;
  }
  return `${major}.${minor}.${patch + 1}`;
}

function writeFileAtomic(targetPath, contents) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, contents);
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* Temp file may not exist yet. */
    }
    throw error;
  }
}

function main() {
  const packagePath = path.join(root, "package.json");
  const versionPath = path.join(root, "VERSION");
  const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  if (fs.existsSync(versionPath)) {
    const currentTag = fs.readFileSync(versionPath, "utf8").trim();
    if (currentTag !== `v${pkg.version}`) {
      throw new Error(
        `VERSION (${currentTag}) does not match package.json (v${pkg.version}).`,
      );
    }
  }
  pkg.version = nextVersion(pkg.version);
  writeFileAtomic(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
  const lockPath = path.join(root, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    lock.version = pkg.version;
    if (lock.packages?.[""]) lock.packages[""].version = pkg.version;
    writeFileAtomic(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }
  writeFileAtomic(versionPath, `v${pkg.version}\n`);
  console.log(`Version bumped to v${pkg.version}`);
}

const invokedPath =
  process.argv[1] === undefined
    ? undefined
    : (() => {
        try {
          return fs.realpathSync(process.argv[1]);
        } catch {
          return path.resolve(process.argv[1]);
        }
      })();
if (invokedPath === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main();
}

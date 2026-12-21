#!/usr/bin/env node
/**
 * Full check: typecheck, build, then tests. Used by `zyrk run check`.
 * Runs the repo-local binaries; requires `zyrk install` to have been run.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const tscEntry = path.join(root, "node_modules", "typescript", "bin", "tsc");
const vitestEntry = path.join(root, "node_modules", "vitest", "vitest.mjs");

const steps = [
  ["typecheck", tscEntry, ["-p", "tsconfig.json"]],
  ["build", tscEntry, ["-p", "tsconfig.build.json"]],
  ["test", vitestEntry, ["run"]],
];

for (const [name, entry, args] of steps) {
  if (!existsSync(entry)) {
    console.error(`check: missing ${entry}; run zyrk install first`);
    process.exit(1);
  }
  console.log(`\n--- zyrk check: ${name} ---`);
  const result = spawnSync(process.execPath, [entry, ...args], {
    stdio: "inherit",
    cwd: root,
  });
  if (result.error) {
    console.error(`check: ${name} failed to start: ${result.error.message}`);
    process.exit(1);
  }
  const status = result.signal === null ? (result.status ?? 1) : 1;
  if (status !== 0) {
    process.exit(status);
  }
}

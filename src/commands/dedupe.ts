/** Collapse duplicate compatible versions within declared dependency ranges. */
import * as path from "node:path";
import { findProjectBoundary } from "../config/paths.ts";
import { ZyrkError } from "../errors.ts";
import type { RegistryClient } from "../fetch/registry.ts";
import {
  installProject,
  type InstallOptions,
  type InstallResult,
} from "../install/run.ts";
import { findWorkspaceRoot } from "../install/workspaces.ts";
import { readLockfile } from "../lockfile/read.ts";
import type { Store } from "../store/layout.ts";

export type DedupeResult = {
  exitCode: number;
  check: boolean;
  planOnly: boolean;
  beforeNodes: number;
  afterNodes: number;
  removedDuplicates: number;
  readiness: InstallResult["readiness"];
  warnings: string[];
};

export type DedupeOptions = {
  projectDir: string;
  args: readonly string[];
  store: Store;
  registry: RegistryClient;
  env: NodeJS.ProcessEnv;
  onProgress?: InstallOptions["onProgress"];
};

export async function runDedupeCommand(
  options: DedupeOptions,
): Promise<DedupeResult> {
  let check = false;
  let planOnly = false;
  let ignoreScripts = false;
  let lockfileOnly = false;
  let offline = false;

  for (const arg of options.args) {
    if (arg === "--check") check = true;
    else if (arg === "--plan") planOnly = true;
    else if (arg === "--ignore-scripts") ignoreScripts = true;
    else if (arg === "--lockfile-only") lockfileOnly = true;
    else if (arg === "--offline") offline = true;
    else if (arg.startsWith("--registry=")) continue;
    else {
      throw new ZyrkError("ZYRK_USAGE", `Unknown option for dedupe: ${arg}.`, {
        remedy: "Run `zyrk dedupe --help` for supported options.",
      });
    }
  }

  const boundary =
    (await findWorkspaceRoot(options.projectDir)) ??
    (await findProjectBoundary(options.projectDir));
  if (!boundary) {
    throw new ZyrkError(
      "ZYRK_MANIFEST_INVALID",
      "Cannot find a project package.json.",
      { remedy: "Run `zyrk dedupe` inside a project directory." },
    );
  }
  const existing = await readLockfile(path.join(boundary, "package-lock.json"));
  const beforeNodes = Object.keys(existing?.doc.zyrk?.nodes ?? {}).length;

  const isPreview = check || planOnly;
  const result = await installProject({
    projectDir: options.projectDir,
    store: options.store,
    registry: options.registry,
    env: options.env,
    mutation: { update: [] },
    plan: isPreview,
    ignoreScripts,
    lockfileOnly,
    offline,
    ...(options.onProgress !== undefined
      ? { onProgress: options.onProgress }
      : {}),
  });

  const afterNodes = result.packages;
  const removedDuplicates = Math.max(0, beforeNodes - afterNodes);
  return {
    exitCode: check && removedDuplicates > 0 ? 1 : 0,
    check,
    planOnly,
    beforeNodes,
    afterNodes,
    removedDuplicates,
    readiness: result.readiness,
    warnings: result.warnings,
  };
}

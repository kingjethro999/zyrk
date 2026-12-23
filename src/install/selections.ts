/**
 * Read a lockfile's registry selections whichever graph shape it records.
 * Workspace locks keep their graph under `workspaceGraph` and leave the
 * single-project `nodes` and `roots` tables empty by contract, so reading
 * those tables directly makes every workspace look uninstalled.
 */
import * as path from "node:path";
import { readLockfile } from "../lockfile/read.ts";
import { isPlainObject } from "../util/common.ts";
import { readWorkspaceLock } from "./workspace-lock.ts";

type Selection = { name: string; version: string };

async function readLocked(root: string) {
  const extension = (await readLockfile(path.join(root, "package-lock.json")))
    ?.doc.zyrk;
  const workspace = isPlainObject(
    (extension as { workspaceGraph?: unknown } | undefined)?.workspaceGraph,
  )
    ? (await readWorkspaceLock(root))?.graph
    : undefined;
  return { extension, workspace };
}

/** Every exact registry package in the lock, across all platforms. */
export async function lockedSelections(root: string): Promise<Selection[]> {
  const { extension, workspace } = await readLocked(root);
  return workspace
    ? workspace.nodes.filter((node) => node.kind === "registry")
    : Object.values(extension?.nodes ?? {});
}

/** Look up the locked version behind one importer's direct dependency. */
export async function lockedDirectVersions(
  root: string,
): Promise<(importer: string, dependency: string) => string | undefined> {
  const { extension, workspace } = await readLocked(root);
  if (!workspace)
    return (importer, dependency) => {
      const key = extension?.roots[importer]?.[dependency];
      return key === undefined ? undefined : extension?.nodes[key]?.version;
    };
  const byKey = new Map(workspace.nodes.map((node) => [node.key, node]));
  return (importer, dependency) => {
    const target = byKey
      .get(workspace.importers[importer] ?? "")
      ?.edges.find((edge) => edge.name === dependency)?.target;
    return target === undefined ? undefined : byKey.get(target)?.version;
  };
}

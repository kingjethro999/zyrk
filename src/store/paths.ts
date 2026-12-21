import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import { openStoreDb } from "./db.ts";
import { contextIdFor, graphHash, type GraphDoc } from "./graph.ts";
import type { Store } from "./layout.ts";

const CONTEXT_ID_RE = /^ctx1_[0-9a-f]{128}(?:__repair1_[a-z2-7]{26})?$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

function assertValidContextId(contextId: string): void {
  if (!CONTEXT_ID_RE.test(contextId)) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      "Invalid realization context identity.",
      {
        remedy:
          "Run zyrk repair to reconstruct the realization from verified locked inputs.",
      },
    );
  }
}

function assertValidPackageName(name: string): void {
  if (
    !PACKAGE_NAME_RE.test(name) ||
    name.length > 214 ||
    name === "node_modules" ||
    name === "__proto__" ||
    name === "constructor" ||
    name === "prototype"
  ) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      "Invalid package name for realization path.",
      {
        remedy:
          "Run zyrk repair to reconstruct the realization from verified locked inputs.",
      },
    );
  }
}

export function realizationDirFor(store: Store, contextId: string): string {
  assertValidContextId(contextId);
  return path.join(store.paths.realizationsDir, contextId);
}

/** Package directory for `name`, scoped names included (SPEC 10.2). */
export function packageDirIn(contextDir: string, name: string): string {
  assertValidPackageName(name);
  return path.join(contextDir, "node_modules", ...name.split("/"));
}

/** Physical paths are direct managed children; a DB row never authorizes arbitrary traversal. */
export function validRealizationDirectory(
  store: Store,
  contextId: string,
  directory: string,
): boolean {
  if (!/^ctx1_[0-9a-f]{128}$/.test(contextId)) return false;
  const basename = path.basename(directory);
  return (
    path.dirname(directory) === path.resolve(store.paths.realizationsDir) &&
    (basename === contextId ||
      (basename.startsWith(`${contextId}__`) &&
        /^repair1_[a-z2-7]{26}$/.test(basename.slice(contextId.length + 2))))
  );
}

/** Select one complete active generation, never an arbitrary package/version cache hit. */
export function selectRealizationDirs(
  store: Store,
  graph: GraphDoc,
  precomputedContexts?: ReadonlyMap<string, string>,
): Map<string, string> {
  const contexts =
    precomputedContexts ??
    new Map(
      graph.nodes.map((node) => [node.key, contextIdFor(graph, node.key)]),
    );
  const canonical = (): Map<string, string> =>
    new Map(
      [...contexts].map(([key, id]) => [key, realizationDirFor(store, id)]),
    );
  if (!contexts.size) return canonical();
  const db = openStoreDb(store.paths.dbFile);
  try {
    // A private generation records its verified shared inputs separately.
    // Families retain exact context identities and one suffix across every
    // selected parent/child, so no unrelated active canonical path can split
    // a repaired closure or override a verified replacement incarnation.
    const repairs = db
      .prepare(
        `SELECT context_id,path,created_at FROM realization_instances WHERE verification_state='verified' AND context_id IN (${[...new Set(contexts.values())].map(() => "?").join(",")}) ORDER BY created_at DESC,instance_id DESC`,
      )
      .all(...new Set(contexts.values())) as Array<{
      context_id: string;
      path: string;
      created_at: string;
    }>;
    const families = new Map<string, Map<string, string>>();
    for (const instance of repairs) {
      if (!validRealizationDirectory(store, instance.context_id, instance.path))
        continue;
      const suffix = path
        .basename(instance.path)
        .slice(instance.context_id.length);
      if (!suffix.startsWith("__repair1_")) continue;
      let family = families.get(suffix);
      if (!family) {
        family = new Map();
        families.set(suffix, family);
      }
      family.set(instance.context_id, instance.path);
    }
    for (const family of families.values())
      if ([...contexts.values()].every((id) => family.has(id)))
        return new Map(
          [...contexts].map(([key, id]) => [key, family.get(id)!]),
        );
    const generations = db
      .prepare(
        "SELECT generation_id FROM generations WHERE graph_digest=? AND state='active' ORDER BY activated_at DESC,created_at DESC,generation_id DESC",
      )
      .all(graphHash(graph)) as Array<{ generation_id: string }>;
    for (const generation of generations) {
      const records = db
        .prepare(
          "SELECT gi.context_id,ri.path FROM generation_instances gi JOIN realization_instances ri ON ri.instance_id=gi.instance_id WHERE gi.generation_id=? AND ri.verification_state='verified'",
        )
        .all(generation.generation_id) as Array<{
        context_id: string;
        path: string;
      }>;
      const byContext = new Map(
        records.map((record) => [record.context_id, record.path]),
      );
      if (
        [...contexts.values()].every((id) => {
          const dir = byContext.get(id);
          return dir !== undefined && validRealizationDirectory(store, id, dir);
        })
      )
        return new Map(
          [...contexts].map(([key, id]) => [key, byContext.get(id)!]),
        );
    }
    return canonical();
  } finally {
    db.close();
  }
}

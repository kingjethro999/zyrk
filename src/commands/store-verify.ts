/** Shared store metadata helpers, inventory, verification, and status reporting. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import { openStoreDb, type StoreDb } from "../store/db.ts";
import {
  contextIdFor,
  graphHash,
  validateGraph,
  type GraphDoc,
} from "../store/graph.ts";
import type { Store } from "../store/layout.ts";
import { readSourceManifest } from "../store/manifests.ts";
import { objectPathFor, verifyObjectPayload } from "../store/objects.ts";
import { realizationDirFor } from "../store/realize.ts";
import { verifyRealization } from "../store/verify.ts";
import { hostname, isErrno, pathExists } from "../util/fsx.ts";
import { objectIdOf } from "../util/hash.ts";
import { isProcessAlive } from "../util/proc.ts";

export type Root = {
  kind: "generation" | "pin";
  projectId?: string;
  project?: string;
  graph: string;
  instances: string[];
  sources: string[];
};
export type RootFile = { id: string; root: Root };
export type Item = {
  relative: string;
  kind: "source" | "object" | "realization" | "graph";
  id: string;
};

export function corrupt(subject: string): never {
  throw new ZyrkError(
    "ZYRK_STORE_CORRUPT",
    `Cannot inspect store ${subject}.`,
    {
      remedy:
        "Restore the damaged metadata or re-fetch the affected packages; collection stops until liveness can be established.",
    },
  );
}

export function usage(): never {
  throw new ZyrkError(
    "ZYRK_USAGE",
    "Invalid store or projects command arguments.",
    {
      remedy:
        "Use store path, status, verify --full, gc [--dry-run], pin <project-or-lockfile>, unpin <pin-id>, or projects list / forget <project-id>.",
    },
  );
}

export function component(value: string): string {
  if (!/^[A-Za-z0-9_-]+(?:\.json)?$/.test(value)) corrupt("identifier");
  return value;
}

export async function json(file: string): Promise<unknown> {
  if (!(await fs.lstat(file)).isFile()) corrupt("metadata file type");
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return corrupt("JSON metadata");
  }
}

export async function names(dir: string): Promise<string[]> {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) corrupt("directory type");
    return (await fs.readdir(dir)).sort();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
}

export async function roots(store: Store): Promise<RootFile[]> {
  const result: RootFile[] = [];
  for (const id of await names(store.paths.pinsDir)) {
    component(id);
    const value = (await json(
      path.join(store.paths.pinsDir, id),
    )) as Partial<Root>;
    if (
      !value ||
      !["generation", "pin"].includes(value.kind ?? "") ||
      typeof value.graph !== "string" ||
      !Array.isArray(value.instances) ||
      !Array.isArray(value.sources)
    )
      corrupt("retention root");
    component(value.graph);
    for (const source of value.sources) {
      if (typeof source !== "string") corrupt("source root");
      component(source);
    }
    for (const instance of value.instances) {
      if (
        typeof instance !== "string" ||
        path.dirname(instance) !== store.paths.realizationsDir
      )
        corrupt("instance root");
      component(path.basename(instance));
    }
    if (
      value.kind === "generation" &&
      (typeof value.projectId !== "string" || typeof value.project !== "string")
    )
      corrupt("project root");
    result.push({ id, root: value as Root });
  }
  return result;
}

export async function graphAt(store: Store, id: string): Promise<GraphDoc> {
  component(id);
  const graph = (await json(
    path.join(store.paths.graphsDir, `${id}.json`),
  )) as GraphDoc;
  try {
    validateGraph(graph);
    if (graphHash(graph) !== id) corrupt("graph digest");
  } catch {
    corrupt("graph descriptor");
  }
  for (const node of graph.nodes) component(node.sourceId);
  return graph;
}

export async function safeManifest(store: Store, id: string) {
  component(id);
  const directory = path.join(store.paths.sourcesDir, id);
  await requireType(directory, "directory");
  await requireType(path.join(directory, "manifest.json"), "file");
  return await readSourceManifest(store, id);
}

export async function requireType(target: string, type: "directory" | "file") {
  try {
    const stat = await fs.lstat(target);
    if (type === "directory" ? !stat.isDirectory() : !stat.isFile())
      corrupt("managed entry type");
  } catch {
    corrupt("missing or unreadable managed entry");
  }
}

export async function requireObject(
  store: Store,
  entry: {
    objectId: string;
    innerDigest: string;
    mode: "plain" | "exec";
    size: number;
  },
) {
  component(entry.objectId);
  await requireType(path.join(store.paths.objectsDir, "sha512"), "directory");
  if (objectIdOf(entry.mode, entry.innerDigest) !== entry.objectId)
    corrupt("object identity");
  const target = objectPathFor(store, entry.objectId);
  await requireType(path.dirname(target), "directory");
  await requireType(target, "file");
  const result = await verifyObjectPayload(store, {
    objectId: entry.objectId,
    innerDigestHex: entry.innerDigest,
    modeClass: entry.mode,
    bytes: entry.size,
  });
  if (!result.ok) corrupt(`object payload (${result.reason})`);
}

export function realizationIdentity(id: string): {
  context: string;
  suffix: string;
} {
  const match = /^(ctx1_[0-9a-f]{128})(__repair1_[a-z2-7]{26})?$/.exec(id);
  if (!match) corrupt("physical realization identity");
  return { context: match[1]!, suffix: match[2] ?? "" };
}

export async function inventory(store: Store): Promise<Item[]> {
  const result: Item[] = [];
  for (const [directory, kind] of [
    ["sources", "source"],
    ["realizations", "realization"],
    ["graphs", "graph"],
  ] as const) {
    for (const id of await names(path.join(store.root, directory))) {
      component(id);
      if (kind === "realization") realizationIdentity(id);
      const relative = path.join(directory, id);
      const stat = await fs.lstat(path.join(store.root, relative));
      if (kind === "graph" ? !stat.isFile() : !stat.isDirectory())
        corrupt("inventory entry type");
      result.push({
        relative,
        kind,
        id: kind === "graph" ? id.replace(/\.json$/, "") : id,
      });
    }
  }
  for (const prefix of await names(
    path.join(store.paths.objectsDir, "sha512"),
  )) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) corrupt("object prefix");
    for (const id of await names(
      path.join(store.paths.objectsDir, "sha512", prefix),
    )) {
      if (!/^[0-9a-f]{128}$/.test(id) || !id.startsWith(prefix))
        corrupt("object key");
      const relative = path.join("objects", "sha512", prefix, id);
      if (!(await fs.lstat(path.join(store.root, relative))).isFile())
        corrupt("object type");
      result.push({ relative, kind: "object", id });
    }
  }
  return result;
}

export async function verify(store: Store) {
  let sources = 0,
    objects = 0,
    realizations = 0;
  const checked = new Set<string>();
  const items = await inventory(store);
  for (const { root } of await roots(store)) {
    await graphAt(store, root.graph);
    for (const source of root.sources) await safeManifest(store, source);
    for (const instance of root.instances)
      await requireType(instance, "directory");
  }
  for (const item of items.filter((item) => item.kind === "source")) {
    const doc = await safeManifest(store, item.id);
    for (const entry of doc.manifest.entries)
      if (entry.type === "file" && !checked.has(entry.objectId)) {
        await requireObject(store, entry);
        checked.add(entry.objectId);
        objects++;
      }
    sources++;
  }
  const contexts = new Set<string>();
  const instanceItems = items.filter((item) => item.kind === "realization");
  for (const item of items.filter((item) => item.kind === "graph")) {
    const graph = await graphAt(store, item.id);
    const nodesByContext = new Map(
      graph.nodes.map((node) => [contextIdFor(graph, node.key), node]),
    );
    for (const instance of instanceItems) {
      if (contexts.has(instance.id)) continue;
      const identity = realizationIdentity(instance.id);
      const node = nodesByContext.get(identity.context);
      if (!node) continue;
      const directories = new Map(
        graph.nodes.map((candidate) => [
          candidate.key,
          realizationDirFor(
            store,
            `${contextIdFor(graph, candidate.key)}${identity.suffix}`,
          ),
        ]),
      );
      await verifyRealization({
        store,
        graph,
        rootKey: node.key,
        contextId: identity.context,
        realizationDirs: directories,
      });
      contexts.add(instance.id);
      realizations++;
    }
  }
  if (items.some((item) => item.kind === "object" && !checked.has(item.id)))
    corrupt("object without a source manifest");
  if (
    items.some((item) => item.kind === "realization" && !contexts.has(item.id))
  )
    corrupt("realization without a graph descriptor");
  return { verified: true, sources, objects, realizations };
}

export async function allocation(
  target: string,
  seen = new Set<string>(),
): Promise<{ logicalBytes: number; allocatedBytesEstimate: number }> {
  const stat = await fs.lstat(target);
  let logicalBytes = 0,
    allocatedBytesEstimate = 0;
  const inode = `${stat.dev}:${stat.ino}`;
  if (!seen.has(inode)) {
    seen.add(inode);
    allocatedBytesEstimate += stat.blocks * 512;
    if (stat.isFile()) logicalBytes += stat.size;
  }
  if (stat.isDirectory())
    for (const name of await fs.readdir(target)) {
      const child = await allocation(path.join(target, name), seen);
      logicalBytes += child.logicalBytes;
      allocatedBytesEstimate += child.allocatedBytesEstimate;
    }
  return { logicalBytes, allocatedBytesEstimate };
}

export async function reconcileLeases(db: StoreDb): Promise<number> {
  const rows = db
    .prepare(
      "SELECT lease_id, holder_pid, holder_start_id, holder_host FROM leases WHERE state='active'",
    )
    .all() as {
    lease_id: string;
    holder_pid: number;
    holder_start_id: string | null;
    holder_host: string;
  }[];
  const host = hostname();
  const now = new Date().toISOString();
  let released = 0;
  for (const row of rows) {
    if (row.holder_host !== host) continue;
    if (
      await isProcessAlive({
        pid: row.holder_pid,
        startId: row.holder_start_id,
      })
    )
      continue;
    db.prepare(
      "UPDATE leases SET state='released', heartbeat_at=? WHERE lease_id=? AND state='active'",
    ).run(now, row.lease_id);
    released++;
  }
  return released;
}

export async function activeSessionCounts(
  db: StoreDb,
): Promise<Map<string, number>> {
  const rows = db
    .prepare("SELECT scope_json FROM leases WHERE state='active'")
    .all() as { scope_json: string }[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    let generationId: unknown;
    try {
      generationId = (JSON.parse(row.scope_json) as { generationId?: unknown })
        .generationId;
    } catch {
      continue;
    }
    if (typeof generationId !== "string") continue;
    const generation = db
      .prepare("SELECT project_id FROM generations WHERE generation_id = ?")
      .get(generationId) as { project_id: string | null } | undefined;
    if (generation?.project_id)
      counts.set(
        generation.project_id,
        (counts.get(generation.project_id) ?? 0) + 1,
      );
  }
  return counts;
}

export async function status(store: Store) {
  let activeSessions = 0;
  if (await pathExists(store.paths.dbFile)) {
    const db = openStoreDb(store.paths.dbFile);
    try {
      await reconcileLeases(db);
      for (const count of (await activeSessionCounts(db)).values())
        activeSessions += count;
    } finally {
      db.close();
    }
  }
  const categories: Record<string, unknown> = {};
  for (const name of [
    "objects",
    "sources",
    "realizations",
    "graphs",
    "staging",
    "quarantine",
    "trash",
  ] as const) {
    categories[name] = await allocation(path.join(store.root, name));
  }
  const total = await allocation(store.root);
  const retained = await roots(store);
  let logicalSourceBytesReferencedByProjects = 0;
  for (const { root } of retained.filter(
    ({ root }) => root.kind === "generation",
  )) {
    for (const id of new Set(root.sources))
      logicalSourceBytesReferencedByProjects += (await safeManifest(store, id))
        .manifest.totals.logicalBytes;
  }
  return {
    initialized: true,
    categories,
    logicalSourceBytesReferencedByProjects,
    ...total,
    allocationMethod:
      "Estimate from st_blocks deduplicated by device/inode; reflink extent sharing and exclusive reclaimability are unknown.",
    privateProjectBytes: "unavailable",
    archivesAndFetchCaches: "unavailable",
    buildOutputsAndToolCaches: "unavailable",
    retentionRoots: retained.length,
    activeSessions,
    graceDays: 30,
  };
}

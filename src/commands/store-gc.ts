/** Store retention roots, project listings, pinning, and garbage collection. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import { lockedGraph } from "../install/lock.ts";
import type { NpmLockDoc } from "../lockfile/types.ts";
import { openStoreDb, type StoreDb } from "../store/db.ts";
import { contextIdFor, createGraphDoc, graphHash } from "../store/graph.ts";
import type { Store } from "../store/layout.ts";
import { objectPathFor } from "../store/objects.ts";
import { realizationDirFor, selectRealizationDirs } from "../store/realize.ts";
import { verifyRealization } from "../store/verify.ts";
import {
  isErrno,
  pathExists,
  rmrfNoFollow,
  writeFileAtomic,
} from "../util/fsx.ts";
import { randomId } from "../util/ids.ts";
import {
  activeSessionCounts,
  allocation,
  component,
  corrupt,
  graphAt,
  inventory,
  json,
  names,
  realizationIdentity,
  reconcileLeases,
  requireObject,
  roots,
  safeManifest,
  usage,
  type Item,
  type Root,
} from "./store-verify.ts";

const GRACE_MS = 30 * 86400_000;

export async function listProjects(store: Store) {
  const projects = new Map<
    string,
    {
      projectId: string;
      path: string;
      graphs: string[];
      reachability: string;
      activeSessions: number;
    }
  >();
  const sessionCounts = new Map<string, number>();
  if (await pathExists(store.paths.dbFile)) {
    const db = openStoreDb(store.paths.dbFile);
    try {
      await reconcileLeases(db);
      for (const [id, count] of await activeSessionCounts(db))
        sessionCounts.set(id, count);
    } finally {
      db.close();
    }
  }
  for (const { root } of await roots(store)) {
    if (root.kind !== "generation" || !root.projectId || !root.project)
      continue;
    let project = projects.get(root.projectId);
    if (!project) {
      let reachability = "uncertain; retained";
      try {
        const state = (await json(
          path.join(
            root.project,
            "node_modules",
            ".zyrk",
            "install-state.json",
          ),
        )) as { projectId?: string };
        reachability =
          state.projectId === root.projectId
            ? "present"
            : "identity mismatch; retained";
      } catch (error) {
        if (isErrno(error, "ENOENT"))
          reachability = "missing; retained until explicitly forgotten";
      }
      project = {
        projectId: root.projectId,
        path: root.project,
        graphs: [],
        reachability,
        activeSessions: sessionCounts.get(root.projectId) ?? 0,
      };
      projects.set(root.projectId, project);
    }
    project.graphs.push(root.graph);
  }
  return { projects: [...projects.values()] };
}

export async function forgetProject(store: Store, id: string) {
  component(id);
  const found = (await roots(store)).filter(
    ({ root }) => root.kind === "generation" && root.projectId === id,
  );
  if (!found.length) usage();
  if (await pathExists(store.paths.dbFile)) {
    const db = openStoreDb(store.paths.dbFile);
    try {
      await reconcileLeases(db);
      if ((await activeSessionCounts(db)).has(id))
        throw new ZyrkError(
          "ZYRK_POLICY_DENIED",
          "Active zyrk sessions are using this project's generations.",
          {
            remedy:
              "Stop the running zyrk sessions for this project, then retry.",
          },
        );
    } finally {
      db.close();
    }
  }
  for (const root of found)
    await fs.unlink(path.join(store.paths.pinsDir, root.id));
  if (await pathExists(store.paths.dbFile)) {
    const db = openStoreDb(store.paths.dbFile);
    try {
      db.prepare("UPDATE roots SET state = 'removed' WHERE project_id = ?").run(
        id,
      );
      db.prepare(
        "UPDATE generations SET state = 'abandoned' WHERE project_id = ?",
      ).run(id);
    } finally {
      db.close();
    }
  }
  return {
    forgotten: id,
    removedRoots: found.length,
    impact:
      "Surviving links in this project or moved/copied locations may break after collection. Reinstall or pin their closure before collecting.",
  };
}

export async function pin(store: Store, target: string) {
  const stat = await fs.stat(target);
  const lockPath = stat.isDirectory()
    ? path.join(target, "package-lock.json")
    : target;
  const resolved = lockedGraph((await json(lockPath)) as NpmLockDoc);
  const graph = createGraphDoc(
    resolved.nodes.map((node) => ({ ...node, deps: node.edges })),
  );
  const sources = [...new Set(graph.nodes.map((node) => node.sourceId))];
  for (const id of sources) {
    component(id);
    const doc = await safeManifest(store, id);
    for (const entry of doc.manifest.entries)
      if (entry.type === "file") {
        await requireObject(store, entry);
      }
  }
  const instances: string[] = [];
  const directories = selectRealizationDirs(store, graph);
  for (const node of graph.nodes) {
    const context = contextIdFor(graph, node.key);
    if (await pathExists(directories.get(node.key)!)) {
      await verifyRealization({
        store,
        graph,
        rootKey: node.key,
        contextId: context,
        realizationDirs: directories,
      });
      instances.push(directories.get(node.key)!);
    }
  }
  const id = randomId("pin1_");
  const digest = graphHash(graph);
  await writeFileAtomic(
    path.join(store.paths.graphsDir, `${digest}.json`),
    JSON.stringify(graph),
    { mode: 0o600 },
  );
  const root: Root = { kind: "pin", graph: digest, instances, sources };
  await writeFileAtomic(
    path.join(store.paths.pinsDir, `${id}.json`),
    JSON.stringify(root),
    { mode: 0o600 },
  );
  return {
    pinId: id,
    sources: sources.length,
    scope:
      "Verified sources and existing realizations for the current platform. Native compilation still requires the project toolchain; registry metadata and tool downloads are not pinned.",
  };
}

function retire(db: StoreDb, item: Item, store: Store) {
  if (item.kind === "realization") {
    db.prepare(
      "UPDATE realization_instances SET verification_state = 'retired' WHERE path = ?",
    ).run(path.join(store.root, item.relative));
    db.prepare(
      "UPDATE realizations SET readiness = 'retired' WHERE context_id = ? AND NOT EXISTS (SELECT 1 FROM realization_instances WHERE realization_instances.context_id=realizations.context_id AND verification_state != 'retired')",
    ).run(realizationIdentity(item.id).context);
  }
  if (item.kind === "object")
    db.prepare("DELETE FROM objects WHERE object_id = ?").run(item.id);
}

export async function collect(store: Store, dryRun: boolean) {
  const items = await inventory(store);
  const marked = new Set<string>();
  const reasons: string[] = [];
  const retainedRoots = await roots(store);
  const markSource = async (id: string) => {
    component(id);
    marked.add(path.join("sources", id));
    const doc = await safeManifest(store, id);
    for (const entry of doc.manifest.entries)
      if (entry.type === "file") {
        component(entry.objectId);
        marked.add(
          path.relative(store.root, objectPathFor(store, entry.objectId)),
        );
      }
  };
  for (const { root } of retainedRoots) {
    marked.add(path.join("graphs", `${root.graph}.json`));
    const graph = await graphAt(store, root.graph);
    for (const node of graph.nodes) {
      await markSource(node.sourceId);
      marked.add(
        path.relative(
          store.root,
          realizationDirFor(store, contextIdFor(graph, node.key)),
        ),
      );
    }
    for (const id of root.sources) await markSource(id);
    for (const instance of root.instances)
      marked.add(path.relative(store.root, instance));
  }
  if ((await names(store.paths.stagingDir)).length)
    reasons.push(
      "Staging work exists; retain all content until transactions are reconciled.",
    );
  if (await pathExists(store.paths.dbFile)) {
    const db = openStoreDb(store.paths.dbFile);
    try {
      await reconcileLeases(db);
      if (
        db
          .prepare("SELECT lease_id FROM leases WHERE state != 'released'")
          .all().length
      )
        reasons.push("Active or uncertain process leases protect the store.");
      const activeRoots = db
        .prepare("SELECT project_id FROM roots WHERE state != 'removed'")
        .all() as { project_id: string | null }[];
      if (
        activeRoots.some(
          (root) =>
            !root.project_id ||
            !retainedRoots.some(
              ({ root: durable }) => durable.projectId === root.project_id,
            ),
        )
      )
        reasons.push(
          "Indexed roots without durable descriptors require conservative retention.",
        );
      const indexed = db
        .prepare(
          "SELECT DISTINCT ri.path,gi.context_id,g.generation_id,g.project_id,g.graph_digest,p.canonical_path FROM realization_instances ri JOIN generation_instances gi ON gi.instance_id=ri.instance_id JOIN generations g ON g.generation_id=gi.generation_id JOIN projects p ON p.project_id=g.project_id WHERE g.state != 'abandoned'",
        )
        .all() as {
        path: string;
        context_id: string;
        generation_id: string;
        project_id: string;
        graph_digest: string;
        canonical_path: string;
      }[];
      if (
        indexed.some((row) => {
          if (path.dirname(row.path) === store.paths.realizationsDir)
            return !marked.has(path.relative(store.root, row.path));
          if (
            !/^gen1_[a-z2-7]+$/.test(row.generation_id) ||
            !/^[A-Za-z0-9_-]+$/.test(row.context_id) ||
            path.basename(row.path) !== row.context_id ||
            path.dirname(row.path) !==
              path.join(
                row.canonical_path,
                ".zyrk-local",
                "generations",
                row.generation_id,
              )
          )
            return true;
          return !retainedRoots.some(
            ({ root }) =>
              root.projectId === row.project_id &&
              root.project === row.canonical_path &&
              root.graph === row.graph_digest,
          );
        })
      )
        reasons.push(
          "Additional indexed generation instances require conservative retention.",
        );
    } finally {
      db.close();
    }
  }
  const marksFile = path.join(store.paths.metadataDir, "gc-unreferenced.json");
  const prior = (await pathExists(marksFile))
    ? ((await json(marksFile)) as Record<string, number>)
    : {};
  if (!prior || typeof prior !== "object" || Array.isArray(prior))
    corrupt("GC grace metadata");
  const next: Record<string, number> = {};
  const now = Date.now();
  let candidates: Item[] = [];
  let graceRetained = 0;
  for (const item of items) {
    if (marked.has(item.relative) || reasons.length) continue;
    const first = prior[item.relative];
    if (first !== undefined && (!Number.isFinite(first) || first < 0))
      corrupt("GC grace timestamp");
    if (first !== undefined && first > now) {
      next[item.relative] = first;
      graceRetained++;
      continue;
    }
    next[item.relative] = first ?? now;
    if (first !== undefined && now - first >= GRACE_MS) candidates.push(item);
    else graceRetained++;
  }
  const candidatePaths = new Set(candidates.map((item) => item.relative));
  const retainedInstances = items.filter(
    (item) => item.kind === "realization" && !candidatePaths.has(item.relative),
  );
  for (const item of items.filter((item) => item.kind === "graph")) {
    const graph = await graphAt(store, item.id);
    const contexts = new Set(
      graph.nodes.map((node) => contextIdFor(graph, node.key)),
    );
    const retainedFamilies = new Set(
      retainedInstances
        .map((instance) => realizationIdentity(instance.id))
        .filter((identity) => contexts.has(identity.context))
        .map((identity) => identity.suffix),
    );
    if (!candidatePaths.has(item.relative) || retainedFamilies.size) {
      marked.add(item.relative);
      for (const node of graph.nodes) await markSource(node.sourceId);
      for (const suffix of retainedFamilies)
        for (const context of contexts)
          marked.add(path.join("realizations", `${context}${suffix}`));
    }
  }
  for (const item of items.filter(
    (item) =>
      item.kind === "source" &&
      (!candidatePaths.has(item.relative) || marked.has(item.relative)),
  ))
    await markSource(item.id);
  candidates = candidates.filter((item) => !marked.has(item.relative));
  const report = {
    dryRun,
    candidates: candidates.map(({ relative, kind }) => ({
      path: relative,
      kind,
      reason: "Unreferenced for at least 30 days",
    })),
    retained: items.length - candidates.length,
    graceRetained,
    retentionReasons: reasons,
    removed: 0,
    logicalBytesSelected: 0,
    physicalBytesReclaimed: "unavailable",
  };
  for (const item of candidates)
    report.logicalBytesSelected += (
      await allocation(path.join(store.root, item.relative))
    ).logicalBytes;
  if (dryRun) return report;
  if (reasons.length === 0) {
    await writeFileAtomic(marksFile, JSON.stringify(next), { mode: 0o600 });
  }
  const runId = randomId("gc1_");
  const trash = path.join(store.paths.trashDir, runId);
  await fs.mkdir(trash, { mode: 0o700 });
  await writeFileAtomic(path.join(trash, "plan.json"), JSON.stringify(report), {
    mode: 0o600,
  });
  for (const item of candidates) {
    const dest = path.join(trash, item.relative);
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = path.join(store.root, item.relative);
    const originalMode =
      item.kind === "realization"
        ? (await fs.lstat(source)).mode & 0o777
        : undefined;
    if (originalMode !== undefined) await fs.chmod(source, 0o700);
    try {
      await fs.rename(source, dest);
    } catch (error) {
      if (originalMode !== undefined)
        await fs.chmod(source, originalMode).catch(() => {});
      throw error;
    }
    if (await pathExists(store.paths.dbFile)) {
      const db = openStoreDb(store.paths.dbFile);
      try {
        retire(db, item, store);
      } finally {
        db.close();
      }
    }
    report.removed++;
  }
  await rmrfNoFollow(trash);
  return report;
}

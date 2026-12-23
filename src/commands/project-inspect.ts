/** Project state loading, validation, inspection (list/why), and doctor diagnostics. */
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { renderCommandOutput } from "../cli/terminal.ts";
import { resolveStoreRoot } from "../config/paths.ts";
import { ZyrkError, type ErrorCode } from "../errors.ts";
import { lockedGraph, packageName } from "../install/lock.ts";
import {
  selectPlatformGraph,
  selectWorkspacePlatform,
} from "../install/platform.ts";
import { readWorkspaceLock } from "../install/workspace-lock.ts";
import {
  discoverWorkspaces,
  findWorkspaceRoot,
} from "../install/workspaces.ts";
import {
  manifestFingerprint,
  type ManifestDeclaration,
} from "../lockfile/fingerprints.ts";
import { validateLockDoc } from "../lockfile/read.ts";
import type { ZyrkLockExtension } from "../lockfile/types.ts";
import { openStoreDb } from "../store/db.ts";
import { Store } from "../store/layout.ts";
import { isPlainObject } from "../util/common.ts";
import { sha512Hex } from "../util/hash.ts";
import { canonicalJson } from "../util/json.ts";

export type Obj = Record<string, unknown>;
export const object = isPlainObject;

export function fail(code: ErrorCode, message: string): ZyrkError {
  return new ZyrkError(code, message, {
    remedy:
      "Review the project manifest, run zyrk install to restore its selected graph, and retry.",
  });
}

export async function json(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw fail(
      "ZYRK_MANIFEST_INVALID",
      "Cannot read project metadata as JSON.",
    );
  }
}

export type ProjectCommandOptions = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  json?: boolean;
  workspaceLockHeld?: boolean;
  initialCwd?: string;
};

export type State = {
  generationId: string;
  projectId: string;
  graphDigest: string;
  lockDigest: string;
  readiness: string;
  linker?: "private" | "shared";
  omitDev?: boolean;
  direct: { name: string; target: string }[];
};

export type LoadedExtension = Pick<ZyrkLockExtension, "manifest" | "roots"> & {
  nodes: Record<
    string,
    Pick<
      ZyrkLockExtension["nodes"][string],
      "name" | "version" | "source" | "edges" | "peers"
    >
  >;
};

export function validateState(raw: unknown): State {
  if (
    !object(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.generationId !== "string" ||
    !/^gen1_[\w-]+$/.test(raw.generationId) ||
    typeof raw.projectId !== "string" ||
    typeof raw.graphDigest !== "string" ||
    typeof raw.lockDigest !== "string" ||
    typeof raw.readiness !== "string" ||
    (raw.linker !== undefined &&
      raw.linker !== "private" &&
      raw.linker !== "shared") ||
    (raw.omitDev !== undefined && typeof raw.omitDev !== "boolean") ||
    !Array.isArray(raw.direct) ||
    raw.direct.some(
      (e) =>
        !object(e) ||
        typeof e.name !== "string" ||
        !packageName(e.name) ||
        typeof e.target !== "string",
    )
  )
    throw fail(
      "ZYRK_STORE_CORRUPT",
      "Project install state is missing or malformed.",
    );
  return raw as unknown as State;
}

export async function load(project: string): Promise<{
  state: State;
  extension: LoadedExtension;
}> {
  const state = validateState(
    await json(path.join(project, "node_modules/.zyrk/install-state.json")),
  );
  const workspaceRoot = await findWorkspaceRoot(project);
  if (workspaceRoot) {
    const workspace = await discoverWorkspaces(workspaceRoot);
    const locked = await readWorkspaceLock(workspaceRoot, workspace);
    if (
      !locked ||
      locked.doc.zyrk?.manifest !== workspace.manifestFingerprint ||
      state.lockDigest !== sha512Hex(canonicalJson(locked.doc))
    )
      throw fail(
        "ZYRK_LOCK_MISMATCH",
        "The workspace manifests, authoritative lock and installed generation disagree.",
      );
    const importer = workspace.importers.find(
      (item) => item.directory === project,
    );
    const activeGraph = selectWorkspacePlatform(
      locked.graph,
      undefined,
      state.omitDev,
    );
    const own = activeGraph.nodes.find(
      (node) => node.kind === "local" && node.importer === importer?.id,
    );
    if (!own)
      throw fail(
        "ZYRK_LOCK_MISMATCH",
        "The selected workspace importer is absent from the authoritative graph.",
      );
    return {
      state,
      extension: {
        manifest: manifestFingerprint(importer!.manifest),
        roots: {
          ".": Object.fromEntries(
            own.edges.map((edge) => [edge.name, edge.target]),
          ),
        },
        nodes: Object.fromEntries(
          activeGraph.nodes.map((node) => [
            node.key,
            {
              name: node.name,
              version: node.version,
              source:
                node.kind === "registry"
                  ? node.sourceId
                  : `workspace:${node.importer}`,
              edges: Object.fromEntries(
                node.edges.map((edge) => [edge.name, edge.target]),
              ),
              peers: node.peers,
            },
          ]),
        ),
      },
    };
  }
  let doc;
  let parsedGraph;
  try {
    doc = validateLockDoc(
      await json(path.join(project, "package-lock.json")),
      "project package-lock.json",
    );
    parsedGraph = lockedGraph(doc);
  } catch {
    throw fail(
      "ZYRK_LOCK_MISMATCH",
      "Cannot inspect the installed graph: package-lock.json has no compatible zyrk extension.",
    );
  }
  if (
    sha512Hex(canonicalJson(doc)) !== state.lockDigest ||
    doc.zyrk === undefined
  )
    throw fail(
      "ZYRK_LOCK_MISMATCH",
      "The installed generation and package-lock.json disagree.",
    );
  const graph = selectPlatformGraph(
    {
      ...parsedGraph,
      roots: parsedGraph.roots.filter((root) =>
        state.direct.some((entry) => entry.name === root.name),
      ),
    },
    new Set(
      Object.keys(
        object(doc.packages?.[""]?.optionalDependencies)
          ? doc.packages[""]!.optionalDependencies
          : {},
      ),
    ),
  );
  return {
    state,
    extension: {
      ...doc.zyrk,
      roots: {
        ".": Object.fromEntries(
          graph.roots.map((root) => [root.name, root.target]),
        ),
      },
      nodes: Object.fromEntries(
        graph.nodes.map((node) => [
          node.key,
          {
            ...doc.zyrk!.nodes[node.key]!,
            edges: Object.fromEntries(
              node.edges.map((edge) => [edge.name, edge.target]),
            ),
            peers: Object.fromEntries(
              node.peerBindings.map((peer) => [peer.name, peer.target]),
            ),
          },
        ]),
      ),
    },
  };
}

export function emit(
  options: ProjectCommandOptions,
  result: unknown,
  human: string,
): void {
  options.stdout.write(
    options.json
      ? JSON.stringify({
          schemaVersion: 1,
          command: options.command,
          ...(result as Obj),
        }) + "\n"
      : renderCommandOutput(
          options.command,
          options.command === "doctor" && options.stdout.isTTY
            ? JSON.stringify(result)
            : `${human}\n`,
          {
            ...(options.stdout.isTTY === undefined
              ? {}
              : { isTTY: options.stdout.isTTY }),
            color:
              options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
          },
        ),
  );
}

export async function retentionDetails(
  env: NodeJS.ProcessEnv,
  state: State,
): Promise<{ source: string; context: string; projects: string[] }[]> {
  try {
    const store = await Store.open({ root: resolveStoreRoot({ env }).root });
    if (!store.initialized) return [];
    const db = openStoreDb(store.paths.dbFile);
    try {
      const rows = db
        .prepare(
          `SELECT r.source_id, gi.context_id FROM generation_instances gi JOIN realizations r ON r.context_id=gi.context_id WHERE gi.generation_id=?`,
        )
        .all(state.generationId);
      return rows.map((row) => ({
        source: String(row.source_id),
        context: String(row.context_id),
        projects: db
          .prepare(
            `SELECT DISTINCT g.project_id FROM generations g JOIN generation_instances gi ON gi.generation_id=g.generation_id JOIN roots root ON root.generation_id=g.generation_id WHERE gi.context_id=? AND root.state <> 'removed' ORDER BY g.project_id`,
          )
          .all(row.context_id!)
          .map((p) => String(p.project_id)),
      }));
    } finally {
      db.close();
    }
  } catch {
    throw fail(
      "ZYRK_STORE_CORRUPT",
      "Cannot inspect the installed generation retention metadata.",
    );
  }
}

/** Graph nodes reachable from what the active generation actually links. */
export function installedNodes(
  state: State,
  extension: LoadedExtension,
): Array<[string, LoadedExtension["nodes"][string]]> {
  const activeKeys = new Set<string>();
  const visit = (key: string): void => {
    if (activeKeys.has(key)) return;
    activeKeys.add(key);
    for (const target of Object.values(extension.nodes[key]?.edges ?? {}))
      visit(target);
  };
  for (const entry of state.direct) {
    const key = extension.roots["."]?.[entry.name];
    if (key !== undefined) visit(key);
  }
  return Object.entries(extension.nodes).filter(([key]) => activeKeys.has(key));
}

export async function inspectProject(
  options: ProjectCommandOptions,
  state: State,
  extension: LoadedExtension,
): Promise<number> {
  const installed = installedNodes(state, extension);
  const details = await retentionDetails(options.env, state);
  const selected =
    options.command === "why"
      ? installed.filter(([, n]) => n.name === options.args[0])
      : installed;
  const nodes = selected.map(([key, n]) => ({
    key,
    name: n.name,
    version: n.version,
    source: n.source,
    peers: n.peers,
    contexts: details
      .filter((d) => d.source === n.source)
      .map((d) => d.context),
    retainingProjects: [
      ...new Set(
        details.filter((d) => d.source === n.source).flatMap((d) => d.projects),
      ),
    ],
    dependencies: n.edges,
    direct: Object.entries(extension.roots["."] ?? {})
      .filter(([, target]) => target === key)
      .map(([name]) => name),
    requiredBy: installed.flatMap(([parent, node]) =>
      Object.entries(node.edges)
        .filter(([, target]) => target === key)
        .map(([name]) => ({ parent, name })),
    ),
    realization: state.linker ?? "shared",
  }));
  if (options.command === "why" && !nodes.length)
    throw fail(
      "ZYRK_RESOLUTION_FAILED",
      "The requested package is absent from the installed graph.",
    );
  emit(
    options,
    {
      generationId: state.generationId,
      graphDigest: state.graphDigest,
      readiness: state.readiness,
      nodes,
    },
    nodes
      .map(
        (n) =>
          `${n.name}@${n.version}${n.direct.length ? " (direct: " + n.direct.join(", ") + ")" : ""}${n.requiredBy.length ? " <- " + n.requiredBy.map((p) => extension.nodes[p.parent]?.name).join(", ") : ""}`,
      )
      .join("\n") || "No installed dependencies.",
  );
  return 0;
}

export async function doctor(
  options: ProjectCommandOptions,
  project: string,
  manifest: Obj,
): Promise<number> {
  const diagnostics: {
    code: string;
    severity: "error" | "warning";
    message: string;
  }[] = [];
  const add = (
    code: string,
    message: string,
    severity: "error" | "warning" = "error",
  ) => diagnostics.push({ code, severity, message });
  try {
    const { state, extension } = await load(project);
    if (
      manifestFingerprint(manifest as ManifestDeclaration) !==
      extension.manifest
    )
      add(
        "ZYRK_LOCK_MISMATCH",
        "Dependency declarations differ from the installed lock.",
      );
    if (state.readiness !== "ready")
      add(
        "ZYRK_SCRIPT_BLOCKED",
        "Installed dependencies are intentionally unbuilt or unready.",
      );
    const expected = new Set(state.direct.map((entry) => entry.name));
    for (const item of await readdir(path.join(project, "node_modules"))) {
      if (item.startsWith(".")) continue;
      const names = item.startsWith("@")
        ? (await readdir(path.join(project, "node_modules", item))).map(
            (name) => `${item}/${name}`,
          )
        : [item];
      for (const name of names)
        if (!expected.has(name))
          add(
            "ZYRK_STORE_CORRUPT",
            "Unexpected package entry exists outside the installed projection.",
          );
    }
    for (const entry of state.direct) {
      try {
        const link = path.join(project, "node_modules", entry.name);
        if (
          !(await lstat(link)).isSymbolicLink() ||
          (await realpath(link)) !== (await realpath(entry.target))
        )
          throw new Error();
      } catch {
        add(
          "ZYRK_STORE_CORRUPT",
          `Installed dependency link for ${entry.name} is missing or changed.`,
        );
      }
    }
  } catch (error) {
    add(
      error instanceof ZyrkError ? error.code : "ZYRK_STORE_CORRUPT",
      "Project install state or its lock is missing, invalid, or inconsistent.",
    );
  }
  try {
    const store = await Store.open({
      root: resolveStoreRoot({ env: options.env }).root,
    });
    if (!store.initialized)
      add("ZYRK_STORE_UNSAFE", "The selected user store is not initialized.");
  } catch {
    add(
      "ZYRK_STORE_UNSAFE",
      "The selected user store failed ownership, format, or filesystem safety checks.",
    );
  }
  if (options.env.NODE_PATH)
    add(
      "ZYRK_POLICY_DENIED",
      "NODE_PATH enables ambient package lookup outside the selected graph.",
      "warning",
    );
  if (
    /--preserve-symlinks(?:-main)?(?:\s|=|$)/.test(
      options.env.NODE_OPTIONS ?? "",
    )
  )
    add(
      "ZYRK_POLICY_DENIED",
      "Symlink preservation in NODE_OPTIONS can change dependency and singleton resolution.",
      "warning",
    );
  const ok = !diagnostics.some((d) => d.severity === "error");
  emit(
    options,
    { ok, diagnostics },
    diagnostics.length
      ? diagnostics
          .map((d) => `${d.severity}: ${d.code}: ${d.message}`)
          .join("\n")
      : "Project lock, direct dependency links, readiness, and store safety checks passed.",
  );
  return ok ? 0 : 1;
}

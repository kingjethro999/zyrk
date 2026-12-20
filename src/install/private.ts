/** Source-bound build review and project-private generations (§11–12). */
import {
  readFile,
  mkdir,
  copyFile,
  chmod,
  open,
  symlink,
  lstat,
  readdir,
  realpath,
  unlink,
} from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import { resolveConfigFile } from "../config/paths.ts";
import { Store } from "../store/layout.ts";
import { readSourceManifest } from "../store/manifests.ts";
import { objectPathFor, verifyObjectPayload } from "../store/objects.ts";
import { contextIdFor, graphHash, type GraphDoc } from "../store/graph.ts";
import type { RealizeResult } from "../store/realize.ts";
import type { ResolvedOccurrence } from "../resolve/resolver.ts";
import { sha512Hex } from "../util/hash.ts";
import { canonicalJson } from "../util/json.ts";
import {
  isErrno,
  pathExists,
  rmrfNoFollow,
  writeFileAtomic,
} from "../util/fsx.ts";
import { openStoreDb } from "../store/db.ts";
import { superviseChild } from "../util/proc.ts";
import { redactSecrets } from "../log.ts";
import { acquireLock } from "../util/locks.ts";

export type BuildCandidate = {
  key: string;
  name: string;
  version: string;
  sourceId: string;
  stages: Array<{ name: string; command: string }>;
};
export type BuildReview = BuildCandidate & {
  decision: "approved" | "denied" | "pending";
  policyScope:
    | "user-deny"
    | "project-deny"
    | "workspace-deny"
    | "project-policy"
    | "workspace-policy"
    | "local-session"
    | "none";
};
export const WORKSPACE_POLICY_FILE = "zyrk-workspace.json";
type PortableBuildApproval = {
  name: string;
  version: string;
  sourceId: string;
};
type PortableBuildPolicy = {
  approvedBuilds: PortableBuildApproval[];
  deniedBuilds: string[];
};
function fail(message: string): never {
  throw new ZyrkError("ZYRK_SCRIPT_BLOCKED", message, {
    remedy:
      "Review the exact candidate with zyrk approve-builds, then explicitly approve its package names. Mandatory denials cannot be overridden.",
  });
}
function object(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
export async function candidates(
  nodes: readonly ResolvedOccurrence[],
  dirs: ReadonlyMap<string, string>,
): Promise<BuildCandidate[]> {
  const builds: BuildCandidate[] = [];
  const seenDirs = new Set<string>();
  for (const node of nodes) {
    const directory = dirs.get(node.key);
    if (!directory)
      fail("A selected package has no lifecycle review directory.");
    const physical = await realpath(directory);
    if (seenDirs.has(physical)) continue;
    seenDirs.add(physical);
    let raw: unknown;
    try {
      raw = JSON.parse(
        await readFile(path.join(dirs.get(node.key)!, "package.json"), "utf8"),
      );
    } catch {
      fail("A selected package has no readable manifest for lifecycle review.");
    }
    if (!object(raw) || raw.name !== node.name || raw.version !== node.version)
      fail("A selected package archive disagrees with its source identity.");
    const scripts = object(raw.scripts) ? raw.scripts : {};
    const stages: Array<{ name: string; command: string }> = [];
    for (const name of ["preinstall", "install", "postinstall"])
      if (typeof scripts[name] === "string" && scripts[name].trim())
        stages.push({ name, command: scripts[name] });
    if (
      !stages.some((s) => s.name === "install") &&
      (await pathExists(path.join(dirs.get(node.key)!, "binding.gyp")))
    )
      stages.splice(
        stages.findIndex((s) => s.name === "postinstall") < 0
          ? stages.length
          : stages.findIndex((s) => s.name === "postinstall"),
        0,
        { name: "install", command: "node-gyp rebuild" },
      );
    if (stages.length)
      builds.push({
        key: node.key,
        name: node.name,
        version: node.version,
        sourceId: node.sourceId,
        stages,
      });
  }
  return builds;
}
function denied(table: unknown, build: BuildCandidate): boolean {
  if (table === undefined) return false;
  if (
    !object(table) ||
    Object.keys(table).some((k) => !["default", "allow", "deny"].includes(k)) ||
    (table.default !== undefined && table.default !== "deny") ||
    [table.allow, table.deny].some(
      (v) =>
        v !== undefined &&
        (!Array.isArray(v) || v.some((x) => typeof x !== "string")),
    )
  )
    fail("Unsupported script policy cannot be enforced safely.");
  return (
    Array.isArray(table.deny) &&
    table.deny.some(
      (rule) =>
        rule === "*" ||
        rule === build.name ||
        rule === `${build.name}@${build.version}` ||
        rule === build.sourceId,
    )
  );
}
export function candidateDigest(
  graph: GraphDoc,
  builds: readonly BuildCandidate[],
  policy: unknown,
  patches: string,
): string {
  return sha512Hex(
    canonicalJson({
      graph: graphHash(graph),
      builds,
      policy: policy ?? null,
      patches,
    }),
  );
}
export async function approveCandidate(options: {
  project: string;
  digest: string;
  builds: readonly BuildCandidate[];
  selected: readonly string[];
  env?: NodeJS.ProcessEnv;
  policy?: unknown;
  portable?: boolean;
  lockHeld?: boolean;
}): Promise<void> {
  const project = await realpath(options.project);
  const control = path.join(project, ".zyrk-local");
  try {
    await mkdir(control, { mode: 0o700 });
  } catch (cause) {
    if (!isErrno(cause, "EEXIST")) throw cause;
  }
  const controlStat = await lstat(control);
  if (!controlStat.isDirectory() || controlStat.isSymbolicLink())
    fail("Project approval control directory must be a real directory.");
  const held = options.lockHeld
    ? undefined
    : await acquireLock(path.join(control, "project.lock"), {
        name: "build approval",
      });
  try {
    const user = await readUserPolicy(options.env ?? process.env);
    const portablePolicy = await readPortableApprovals(project);
    const selected = new Set(options.selected);
    const all = selected.has("*");
    for (const name of selected)
      if (
        name !== "*" &&
        !options.builds.some((b) => b.name === name || b.sourceId === name)
      )
        fail("An approval selector does not match a reviewed build candidate.");
    const selectedBuilds = options.builds.filter(
      (build) =>
        all || selected.has(build.name) || selected.has(build.sourceId),
    );
    const deniedSelections = selectedBuilds.filter(
      (build) =>
        denied(user.scripts, build) ||
        denied(options.policy, build) ||
        portablePolicy.deniedBuilds.includes(build.sourceId),
    );
    for (const build of deniedSelections)
      fail(`Build of ${build.name}@${build.version} is denied by policy.`);
    await writeFileAtomic(
      path.join(control, "approvals.json"),
      JSON.stringify({
        schemaVersion: 1,
        candidate: options.digest,
        sources: selectedBuilds.map((build) => build.sourceId).sort(),
      }),
      { mode: 0o600 },
    );
    if (options.portable) {
      await writePortableApprovals(project, selectedBuilds);
    }
  } finally {
    await held?.release();
  }
}

async function readPortableApprovals(
  project: string,
): Promise<PortableBuildPolicy> {
  const file = path.join(project, WORKSPACE_POLICY_FILE);
  let raw: unknown;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      fail("The workspace build-approval file must be a regular file.");
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    if (cause instanceof ZyrkError) throw cause;
    if (isErrno(cause, "ENOENT"))
      return { approvedBuilds: [], deniedBuilds: [] };
    fail("The workspace build-approval file is unreadable or malformed.");
  }
  if (
    !object(raw) ||
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.approvedBuilds) ||
    (raw.deniedBuilds !== undefined &&
      (!Array.isArray(raw.deniedBuilds) ||
        raw.deniedBuilds.some(
          (id) => typeof id !== "string" || !/^src1_[a-f0-9]{40}$/.test(id),
        ))) ||
    raw.approvedBuilds.some(
      (item) =>
        !object(item) ||
        typeof item.name !== "string" ||
        typeof item.version !== "string" ||
        typeof item.sourceId !== "string" ||
        !/^src1_[a-f0-9]{40}$/.test(item.sourceId),
    )
  )
    fail("The workspace build-approval file has an unsupported format.");
  return {
    approvedBuilds: raw.approvedBuilds as PortableBuildApproval[],
    deniedBuilds: (raw.deniedBuilds ?? []) as string[],
  };
}

async function writePortableApprovals(
  project: string,
  selected: readonly BuildCandidate[],
): Promise<void> {
  const current = await readPortableApprovals(project);
  const bySource = new Map(
    current.approvedBuilds.map((item) => [item.sourceId, item]),
  );
  for (const build of selected)
    bySource.set(build.sourceId, {
      name: build.name,
      version: build.version,
      sourceId: build.sourceId,
    });
  await writeFileAtomic(
    path.join(project, WORKSPACE_POLICY_FILE),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        ...(current.deniedBuilds.length
          ? { deniedBuilds: current.deniedBuilds }
          : {}),
        approvedBuilds: [...bySource.values()].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      },
      null,
      2,
    )}\n`,
    { mode: 0o644 },
  );
}

/** One atomic deny file overrides portable, manifest, and legacy local grants. */
export async function revokeBuildApprovals(
  projectDir: string,
  sourceIds: readonly string[],
): Promise<{ revoked: string[] }> {
  if (
    !sourceIds.length ||
    sourceIds.some((id) => !/^src1_[a-f0-9]{40}$/.test(id))
  )
    fail(
      "Revocation requires exact source identities from zyrk approve-builds.",
    );
  const project = await realpath(projectDir);
  const control = path.join(project, ".zyrk-local");
  await mkdir(control, { recursive: true, mode: 0o700 });
  const stat = await lstat(control);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    fail("Project approval control directory must be a real directory.");
  const held = await acquireLock(path.join(control, "project.lock"), {
    name: "build approval revocation",
  });
  try {
    const policy = await readPortableApprovals(project);
    const revoked = [...new Set(sourceIds)].sort();
    const deniedBuilds = [
      ...new Set([...policy.deniedBuilds, ...revoked]),
    ].sort();
    await writeFileAtomic(
      path.join(project, WORKSPACE_POLICY_FILE),
      JSON.stringify(
        {
          schemaVersion: 1,
          approvedBuilds: policy.approvedBuilds.filter(
            (item) => !deniedBuilds.includes(item.sourceId),
          ),
          deniedBuilds,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o644 },
    );
    return { revoked };
  } finally {
    await held.release();
  }
}
async function readUserPolicy(
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  let user: unknown = {};
  try {
    user = JSON.parse(await readFile(resolveConfigFile({ env }), "utf8"));
  } catch (cause) {
    if (!isErrno(cause, "ENOENT"))
      fail("Cannot read mandatory user build policy.");
  }
  if (!object(user)) fail("Mandatory user build policy is malformed.");
  return user;
}
export async function reviewBuildCandidates(options: {
  project: string;
  env: NodeJS.ProcessEnv;
  digest: string;
  builds: readonly BuildCandidate[];
  policy: unknown;
}): Promise<BuildReview[]> {
  if (!options.builds.length) return [];
  const user = await readUserPolicy(options.env);
  let local: unknown;
  try {
    const file = path.join(options.project, ".zyrk-local", "approvals.json");
    if (!(await lstat(file)).isFile())
      fail("Build approval metadata must be a regular file.");
    local = JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    if (cause instanceof ZyrkError) throw cause;
    local = undefined;
  }
  const portable = await readPortableApprovals(options.project);
  return options.builds.map((build) => {
    if (denied(user.scripts, build))
      return { ...build, decision: "denied", policyScope: "user-deny" };
    if (denied(options.policy, build))
      return { ...build, decision: "denied", policyScope: "project-deny" };
    if (portable.deniedBuilds.includes(build.sourceId))
      return { ...build, decision: "denied", policyScope: "workspace-deny" };
    const manifestAllowed =
      object(options.policy) &&
      Array.isArray(options.policy.allow) &&
      options.policy.allow.includes(build.sourceId);
    const workspaceAllowed = portable.approvedBuilds.some(
      (approval) => approval.sourceId === build.sourceId,
    );
    const localAllowed =
      object(local) &&
      local.schemaVersion === 1 &&
      local.candidate === options.digest &&
      Array.isArray(local.sources) &&
      local.sources.includes(build.sourceId);
    if (manifestAllowed)
      return {
        ...build,
        decision: "approved",
        policyScope: "project-policy",
      };
    if (workspaceAllowed)
      return {
        ...build,
        decision: "approved",
        policyScope: "workspace-policy",
      };
    if (localAllowed)
      return {
        ...build,
        decision: "approved",
        policyScope: "local-session",
      };
    return { ...build, decision: "pending", policyScope: "none" };
  });
}

export async function approvedCandidates(
  options: Parameters<typeof reviewBuildCandidates>[0],
): Promise<BuildCandidate[]> {
  return (await reviewBuildCandidates(options)).filter(
    (review) => review.decision === "approved",
  );
}

export async function assertApproved(options: {
  project: string;
  env: NodeJS.ProcessEnv;
  digest: string;
  builds: readonly BuildCandidate[];
  policy: unknown;
}): Promise<void> {
  const approved = await approvedCandidates(options);
  if (approved.length !== options.builds.length) {
    const pending = options.builds.find(
      (build) => !approved.some((item) => item.sourceId === build.sourceId),
    );
    fail(
      pending
        ? `Build of ${pending.name}@${pending.version} has not been approved for this exact source.`
        : "Not every dependency build candidate is approved.",
    );
  }
}
export type MaterializeProgressEvent = {
  completed: number;
  total: number;
  package: { name: string; version: string };
};

/**
 * Keys that must be copied for `writable` keys to be writable: the keys
 * themselves and every package that links to one, transitively. A shared
 * package's links are fixed, so it can only ever reach the shared copy.
 */
export function privateClosure(
  graph: GraphDoc,
  writable: ReadonlySet<string>,
): Set<string> {
  const parents = new Map<string, string[]>();
  for (const node of graph.nodes)
    for (const edge of node.edges) {
      const list = parents.get(edge.target);
      if (list) list.push(node.key);
      else parents.set(edge.target, [node.key]);
    }
  const closure = new Set<string>();
  const pending = [...writable];
  for (;;) {
    const key = pending.pop();
    if (key === undefined) return closure;
    if (closure.has(key)) continue;
    closure.add(key);
    pending.push(...(parents.get(key) ?? []));
  }
}

/**
 * Keys reachable from `keys` through dependency edges, including the keys.
 * A build script may write into anything it can resolve, so a built
 * package's whole dependency tree is copied with it.
 */
export function dependencyClosure(
  graph: GraphDoc,
  keys: Iterable<string>,
): Set<string> {
  const byKey = new Map(graph.nodes.map((node) => [node.key, node]));
  const closure = new Set<string>();
  const pending = [...keys];
  for (;;) {
    const key = pending.pop();
    if (key === undefined) return closure;
    if (closure.has(key)) continue;
    closure.add(key);
    for (const edge of byKey.get(key)?.edges ?? []) pending.push(edge.target);
  }
}

/** Independent file copies in flight while materializing a private graph. */
const COPY_CONCURRENCY = 16;

export async function materializePrivate(options: {
  project: string;
  store: Store;
  graph: GraphDoc;
  generationId: string;
  /**
   * Packages that must be writable (approved builds, patches, mutable
   * packages). Only they and their ancestors are copied; every other package
   * stays linked to its shared realization in `shared`. Omitted, the whole
   * graph is copied.
   */
  writable?: ReadonlySet<string>;
  shared?: RealizeResult;
  /** An earlier result for this generation to extend with more writable keys. */
  extend?: RealizeResult;
  onProgress?: (event: MaterializeProgressEvent) => void;
}): Promise<RealizeResult> {
  const project = await realpath(options.project);
  if (!/^gen1_[a-z2-7]+$/.test(options.generationId))
    fail("Private generation identity is invalid.");
  if (options.writable !== undefined && options.shared === undefined)
    fail("A partial private graph needs its shared realization.");
  const control = path.join(project, ".zyrk-local");
  const generations = path.join(control, "generations");
  for (const directory of [control, generations]) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (cause) {
      if (!isErrno(cause, "EEXIST")) throw cause;
    }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      fail("Private generation parent must be a real directory.");
  }
  const base = path.join(generations, options.generationId);
  if (options.extend === undefined) {
    try {
      await mkdir(base, { mode: 0o700 });
    } catch (cause) {
      if (isErrno(cause, "EEXIST"))
        fail("Private generation already exists; use a fresh identity.");
      throw cause;
    }
  } else {
    const stat = await lstat(base);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      fail("Private generation must be a real directory.");
  }
  const selected =
    options.writable === undefined
      ? undefined
      : privateClosure(options.graph, options.writable);
  const result: RealizeResult = options.extend ?? {
    realizationDirByKey: new Map(),
    packageDirByKey: new Map(),
    created: [],
    reused: [],
  };
  const privateContexts = new Map<string, GraphDoc["nodes"][number]>();
  const fresh = new Map<string, GraphDoc["nodes"][number]>();
  for (const node of options.graph.nodes) {
    const context = contextIdFor(options.graph, node.key),
      dir = path.join(base, context),
      pkg = path.join(dir, "node_modules", ...node.name.split("/"));
    const already = result.packageDirByKey.get(node.key) === pkg;
    if (!already && selected !== undefined && !selected.has(node.key)) {
      const sharedDir = options.shared!.realizationDirByKey.get(node.key);
      const sharedPkg = options.shared!.packageDirByKey.get(node.key);
      if (sharedDir === undefined || sharedPkg === undefined)
        fail("Shared realization lacks a selected package.");
      result.realizationDirByKey.set(node.key, sharedDir);
      result.packageDirByKey.set(node.key, sharedPkg);
      continue;
    }
    result.realizationDirByKey.set(node.key, dir);
    result.packageDirByKey.set(node.key, pkg);
    if (!privateContexts.has(context)) privateContexts.set(context, node);
    if (!already && !fresh.has(context)) {
      fresh.set(context, node);
      result.created.push(context);
      await mkdir(pkg, { recursive: true });
    }
  }
  // Directories and links first, per package; then file payloads, which
  // dominate the cost, a bounded number at a time.
  const copies: Array<() => Promise<void>> = [];
  let materializeCount = 0;
  const materializeTotal = fresh.size;
  for (const node of fresh.values()) {
    materializeCount++;
    options.onProgress?.({
      completed: materializeCount,
      total: materializeTotal,
      package: { name: node.name, version: node.version },
    });
    const pkg = result.packageDirByKey.get(node.key)!;
    const source = (await readSourceManifest(options.store, node.sourceId))
      .manifest;
    const directories = new Set<string>();
    for (const e of source.entries) {
      const file = path.join(pkg, ...e.path.split("/"));
      if (e.type === "dir") directories.add(file);
      else directories.add(path.dirname(file));
    }
    for (const directory of [...directories].sort())
      await mkdir(directory, { recursive: true });
    for (const e of source.entries) {
      if (e.type === "dir") continue;
      const file = path.join(pkg, ...e.path.split("/"));
      if (e.type === "symlink") {
        await symlink(e.target, file);
        continue;
      }
      copies.push(async () => {
        const verified = await verifyObjectPayload(options.store, {
          objectId: e.objectId,
          innerDigestHex: e.innerDigest,
          modeClass: e.mode,
          bytes: e.size,
        });
        if (!verified.ok)
          throw new ZyrkError(
            "ZYRK_STORE_CORRUPT",
            "Cannot initialize a private graph from corrupt source.",
            { remedy: "Repair the verified source before rebuilding." },
          );
        await copyFile(
          objectPathFor(options.store, e.objectId),
          file,
          constants.COPYFILE_FICLONE,
        );
        await chmod(file, e.mode === "exec" ? 0o755 : 0o644);
        if ((await lstat(file)).nlink !== 1)
          throw new ZyrkError(
            "ZYRK_STORE_CORRUPT",
            "Private generation unexpectedly shares a writable inode.",
            { remedy: "Use a filesystem supporting independent file copies." },
          );
      });
    }
  }
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(COPY_CONCURRENCY, copies.length) },
      async () => {
        while (next < copies.length) await copies[next++]!();
      },
    ),
  );
  // Link every private package, including ones from an extended result:
  // a dependency that became private must replace its shared link.
  for (const node of privateContexts.values()) {
    const context = result.realizationDirByKey.get(node.key)!,
      pkg = result.packageDirByKey.get(node.key)!;
    const names = new Set([node.name]);
    for (const edge of node.edges) {
      const target = result.packageDirByKey.get(edge.target)!;
      const slot = names.has(edge.name)
        ? path.join(pkg, "node_modules", ...edge.name.split("/"))
        : path.join(context, "node_modules", ...edge.name.split("/"));
      await mkdir(path.dirname(slot), { recursive: true });
      const existing = await lstat(slot).catch(() => null);
      if (existing?.isSymbolicLink()) await unlink(slot);
      else if (existing) fail("Private dependency slot is not a link.");
      await symlink(target, slot);
      names.add(edge.name);
    }
  }
  return result;
}
/**
 * Remove private generations the project no longer selects. Install calls
 * this under the store liveness barrier after activating `keep`, when no
 * session can lease a superseded generation any more; one that a running
 * session already leased is kept for the next install to remove.
 */
export async function pruneSupersededGenerations(options: {
  project: string;
  projectId: string;
  store: Store;
  keep: string;
}): Promise<{ removed: number; retained: number }> {
  const generations = path.join(
    await realpath(options.project),
    ".zyrk-local",
    "generations",
  );
  const parent = await lstat(generations).catch(() => null);
  if (parent === null) return { removed: 0, retained: 0 };
  if (!parent.isDirectory() || parent.isSymbolicLink())
    fail("Private generation parent must be a real directory.");
  const names = (await readdir(generations)).filter(
    (name) => /^gen1_[a-z2-7]+$/.test(name) && name !== options.keep,
  );
  if (names.length === 0) return { removed: 0, retained: 0 };
  const db = openStoreDb(options.store.paths.dbFile);
  try {
    const leased = new Set<string>();
    for (const row of db
      .prepare("SELECT scope_json FROM leases WHERE state='active'")
      .all()) {
      let scope: unknown;
      try {
        scope = JSON.parse(String(row.scope_json));
      } catch {
        // An unreadable lease could name any generation: keep them all.
        return { removed: 0, retained: names.length };
      }
      const id = object(scope) ? scope.generationId : undefined;
      if (typeof id === "string") leased.add(id);
    }
    let removed = 0,
      retained = 0;
    for (const name of names) {
      const row = db
        .prepare(
          "SELECT state,project_id FROM generations WHERE generation_id=?",
        )
        .get(name) as { state: string; project_id: string } | undefined;
      if (leased.has(name)) {
        retained++;
        continue;
      }
      // Never touch a generation recorded as active or owned elsewhere.
      if (
        row &&
        (row.state === "active" || row.project_id !== options.projectId)
      )
        continue;
      await rmrfNoFollow(path.join(generations, name));
      if (row)
        db.prepare(
          "UPDATE generations SET state='abandoned' WHERE generation_id=? AND project_id=? AND state<>'active'",
        ).run(name, options.projectId);
      removed++;
    }
    return { removed, retained };
  } finally {
    db.close();
  }
}
function quote(v: string): string {
  return "'" + v.replaceAll("'", "'\\''") + "'";
}

const SAFE_BUILD_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SHELL",
  "LANG",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "CC",
  "CXX",
  "AR",
  "RANLIB",
  "MAKE",
  "CFLAGS",
  "CXXFLAGS",
  "LDFLAGS",
  "INIT_CWD",
  "CI",
  "NODE_ENV",
]);
const SAFE_BUILD_ENV_PREFIXES = [
  "LC_",
  "NODE_GYP_",
  "PYTHON",
  "npm_package_",
  "npm_lifecycle_",
];
const SECRET_BUILD_ENV_EXACT = new Set([
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
]);
const SECRET_BUILD_ENV_NAME_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|AUTH)$/i;

export function scrubBuildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      SECRET_BUILD_ENV_EXACT.has(upper) ||
      upper.startsWith("AWS_") ||
      upper.startsWith("STRIPE_") ||
      key.toLowerCase().startsWith("npm_config__auth") ||
      SECRET_BUILD_ENV_NAME_RE.test(upper)
    ) {
      continue;
    }
    if (
      SAFE_BUILD_ENV_EXACT.has(key) ||
      SAFE_BUILD_ENV_EXACT.has(upper) ||
      SAFE_BUILD_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      out[key] = value;
    }
  }
  return out;
}

export type BuildProgressEvent = {
  package: { name: string; version: string };
  stage: string;
  status: "building" | "built";
  index?: number;
  total?: number;
  durationMs?: number;
};

export async function buildPrivate(options: {
  project: string;
  generationId: string;
  nodes: readonly ResolvedOccurrence[];
  builds: readonly BuildCandidate[];
  realized: RealizeResult;
  env: NodeJS.ProcessEnv;
  onProgress?: (event: BuildProgressEvent) => void;
}): Promise<void> {
  if (process.platform === "win32")
    throw new ZyrkError(
      "ZYRK_PLATFORM_UNSUPPORTED",
      "Dependency builds currently require a POSIX shell.",
      { remedy: "Use a supported POSIX development environment." },
    );
  const byKey = new Map(options.nodes.map((n) => [n.key, n]));
  const done = new Set<string>();
  const ordered: BuildCandidate[] = [];
  const walk = (key: string): void => {
    if (done.has(key)) return;
    done.add(key);
    for (const e of byKey.get(key)?.edges ?? []) walk(e.target);
    const b = options.builds.find((x) => x.key === key);
    if (b) ordered.push(b);
  };
  for (const n of options.nodes) walk(n.key);
  const builtDirectories = new Set<string>();
  const total = ordered.length;
  for (let i = 0; i < ordered.length; i++) {
    const build = ordered[i]!;
    const pkg = await realpath(
      options.realized.packageDirByKey.get(build.key)!,
    );
    if (builtDirectories.has(pkg)) continue;
    builtDirectories.add(pkg);
    const bindir = path.join(
      options.realized.realizationDirByKey.get(build.key)!,
      "node_modules",
      ".bin",
    );
    await mkdir(bindir, { recursive: true });
    for (const edge of byKey.get(build.key)?.edges ?? []) {
      const child = byKey.get(edge.target)!;
      const root = await realpath(
        options.realized.packageDirByKey.get(child.key)!,
      );
      for (const [name, target] of Object.entries(child.bin)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
          fail("A dependency has an unsafe executable name.");
        const file = await realpath(path.resolve(root, target)).catch(() => "");
        if (!file || (file !== root && !file.startsWith(root + path.sep)))
          fail("A dependency binary escapes the private graph.");
        const handle = await open(file, "r");
        const prefix = Buffer.alloc(256);
        let count: number;
        let targetStat;
        try {
          targetStat = await handle.stat();
          if (!targetStat.isFile())
            fail("A dependency binary target is not a regular file.");
          count = (await handle.read(prefix, 0, prefix.length, 0)).bytesRead;
        } finally {
          await handle.close();
        }
        const firstLine =
          prefix.subarray(0, count).toString("utf8").split("\n")[0] ?? "";
        const isNode = firstLine.startsWith("#!")
          ? /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:[^\s]*\/)?node(?:\s|$)/.test(
              firstLine,
            )
          : /\.(?:[cm]?js|ts)$/.test(file);
        const dest = path.join(bindir, name);
        if (
          (targetStat.mode & 0o111) !== 0 &&
          (!isNode || firstLine.startsWith("#!"))
        ) {
          await unlink(dest).catch((cause) => {
            if (!isErrno(cause, "ENOENT")) throw cause;
          });
          await symlink(file, dest);
        } else {
          if (!isNode)
            fail("Non-executable dependency bin has no Node entry point.");
          await writeFileAtomic(
            dest,
            `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(file)} "$@"\n`,
            { mode: 0o755 },
          );
        }
      }
    }
    for (const stage of build.stages) {
      options.onProgress?.({
        package: { name: build.name, version: build.version },
        stage: stage.name,
        status: "building",
        index: i + 1,
        total,
      });
      const start = Date.now();
      const baseEnv = scrubBuildEnv(options.env);
      const env = {
        ...baseEnv,
        PATH: bindir + path.delimiter + (baseEnv.PATH ?? ""),
        INIT_CWD: options.project,
        npm_lifecycle_event: stage.name,
        npm_lifecycle_script: stage.command,
        npm_package_json: path.join(pkg, "package.json"),
        npm_execpath: path.resolve(import.meta.dirname, "../../bin/zyrk.js"),
        npm_config_user_agent: `zyrk node/${process.version} ${process.platform} ${process.arch}`,
      };
      const outcome = await superviseChild("/bin/sh", ["-c", stage.command], {
        cwd: pkg,
        env,
        capture: true,
      });
      const logFile = `${sha512Hex(build.key + stage.name).slice(0, 24)}.log`;
      const relativeLogPath = path.join(
        ".zyrk-local",
        "generations",
        options.generationId,
        logFile,
      );
      const logPath = path.join(options.project, relativeLogPath);
      await writeFileAtomic(
        logPath,
        redactSecrets(outcome.stdout + outcome.stderr),
        { mode: 0o600 },
      );
      if (outcome.exitCode !== 0) {
        const errorOutput = (outcome.stderr || outcome.stdout).trim();
        const outputTail = errorOutput
          ? redactSecrets(errorOutput).split("\n").slice(-15).join("\n")
          : "";
        throw new ZyrkError(
          "ZYRK_BUILD_FAILED",
          `Dependency ${build.name}@${build.version} failed its ${stage.name} build (exit code ${outcome.exitCode}).${
            outputTail
              ? `\n\n--- Build error output (last lines) ---\n${outputTail}\n---------------------------------------`
              : ""
          }`,
          {
            remedy: `Inspect full build log at ${relativeLogPath} and fix the required toolchain or dependency before retrying. The previous generation remains selected.`,
            detail: { exitCode: outcome.exitCode, logPath: relativeLogPath },
          },
        );
      }
      options.onProgress?.({
        package: { name: build.name, version: build.version },
        stage: stage.name,
        status: "built",
        index: i + 1,
        total,
        durationMs: Date.now() - start,
      });
    }
  }
}

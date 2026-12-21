/**
 * Realization verification before reuse (S01, SPEC 11.7, I-001/I-014).
 *
 * An existing realization directory is never trusted by existence alone:
 * restored caches, tooling accidents, or local corruption can change bytes,
 * replace files, add entries, or retarget dependency links without touching
 * the content-addressed objects they were built from. Before a reused
 * realization backs execution, this module checks the exact tree:
 *
 * - source identity matches the node's recorded name, version, and source
 * - every manifest file exists with the recorded size, sha512 digest, and
 *   normalized mode class (files are hashed directly: a replaced file
 *   shares no inode with its object, so only direct hashing proves the
 *   bytes about to execute are the verified ones)
 * - manifest directories and symlinks exist with the recorded type and
 *   exact link target text
 * - every dependency slot holds a symlink with the exact recorded target;
 *   changed targets fail, including transitive children reached through
 *   the graph
 * - no extra files, directories, symlinks, or special entries exist
 *   anywhere in the context (real directories are allowed only when the
 *   manifest lists them or when they are strict ancestors of covered
 *   paths, since extraction creates implied parents without recording
 *   them)
 *
 * Any mismatch fails with ZYRK_STORE_CORRUPT and changes nothing: suspect
 * content is never repaired in place and never executed. Fail-closed is
 * deliberate; the repair protocol that rebuilds replacements at new paths
 * is a later milestone.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { ZyrkError } from "../errors.ts";
import { isErrno } from "../util/fsx.ts";
import { committedMode } from "../util/hash.ts";
import { computeContextIds, type GraphDoc, type GraphNode } from "./graph.ts";
import { Store } from "./layout.ts";
import {
  readSourceManifest,
  type ManifestEntry,
  type SourceManifestDoc,
} from "./manifests.ts";
import {
  packageDirIn,
  selectRealizationDirs,
  validRealizationDirectory,
} from "./paths.ts";

export type FileVerifyTask = {
  full: string;
  size: number;
  expectedMode: number;
  innerDigest: string;
  nodeKey: string;
  contextId: string;
  contextDir: string;
  entryPath: string;
};

type FileVerifyFailure = {
  ok: false;
  reason:
    | "missing"
    | "symlink"
    | "not-regular"
    | "size-changed"
    | "mode-changed"
    | "content-changed"
    | "io-error";
  task: FileVerifyTask;
  foundSize?: number;
  message?: string;
};

type CompactVerifyFailure = {
  ok: false;
  chunkId: number;
  offset: number;
  reason:
    | "missing"
    | "symlink"
    | "not-regular"
    | "size-changed"
    | "mode-changed"
    | "content-changed"
    | "io-error";
  foundSize?: number;
  message?: string;
};

type FileVerifyResponse = { ok: true; chunkId: number } | CompactVerifyFailure;

type CompactVerifyTuple = [
  full: string,
  size: number,
  expectedMode: number,
  innerDigest: string,
];

const OPEN_VERIFY_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

function corruptForTask(
  task: FileVerifyTask,
  reason: string,
  detail: Record<string, unknown> = {},
): ZyrkError {
  return new ZyrkError(
    "ZYRK_STORE_CORRUPT",
    `stored realization failed verification: ${reason}`,
    {
      detail: {
        context: task.contextId,
        node: task.nodeKey,
        path: task.contextDir,
        ...detail,
      },
      remedy:
        "run zyrk repair for the affected project; shared realizations must never be edited or removed in place",
    },
  );
}

function throwForFailure(failure: FileVerifyFailure): never {
  const { task } = failure;
  switch (failure.reason) {
    case "missing":
      throw corruptForTask(task, "manifest file is missing", {
        entryPath: task.entryPath,
      });
    case "symlink":
      throw corruptForTask(task, "manifest file is a symlink", {
        entryPath: task.entryPath,
      });
    case "not-regular":
      throw corruptForTask(task, "manifest file is not a regular file", {
        entryPath: task.entryPath,
      });
    case "size-changed":
      throw corruptForTask(task, "manifest file size changed", {
        entryPath: task.entryPath,
        expected: task.size,
        found: failure.foundSize,
      });
    case "mode-changed":
      throw corruptForTask(task, "manifest file mode class changed", {
        entryPath: task.entryPath,
        expected: task.expectedMode,
      });
    case "content-changed":
      throw corruptForTask(task, "manifest file content changed", {
        entryPath: task.entryPath,
      });
    case "io-error":
      throw new Error(failure.message ?? "verification I/O failure");
  }
}

export function verifyFileTaskSync(
  task: FileVerifyTask,
  readBuffer: Buffer,
): void {
  let fd: number;
  try {
    fd = openSync(task.full, OPEN_VERIFY_FLAGS);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw corruptForTask(task, "manifest file is a symlink", {
        entryPath: task.entryPath,
      });
    }
    if (isErrno(error, "ENOENT")) {
      throw corruptForTask(task, "manifest file is missing", {
        entryPath: task.entryPath,
      });
    }
    throw error;
  }
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw corruptForTask(task, "manifest file is not a regular file", {
        entryPath: task.entryPath,
      });
    }
    if (fileStat.size !== task.size) {
      throw corruptForTask(task, "manifest file size changed", {
        entryPath: task.entryPath,
        expected: task.size,
        found: fileStat.size,
      });
    }
    if (
      process.platform !== "win32" &&
      (fileStat.mode & 0o7777) !== task.expectedMode
    ) {
      throw corruptForTask(task, "manifest file mode class changed", {
        entryPath: task.entryPath,
        expected: task.expectedMode,
      });
    }
    const hash = createHash("sha512");
    if (fileStat.size > 0) {
      let position = 0;
      for (;;) {
        const bytesRead = readSync(
          fd,
          readBuffer,
          0,
          readBuffer.length,
          position,
        );
        if (bytesRead === 0) break;
        hash.update(readBuffer.subarray(0, bytesRead));
        position += bytesRead;
      }
    }
    if (hash.digest("hex") !== task.innerDigest) {
      throw corruptForTask(task, "manifest file content changed", {
        entryPath: task.entryPath,
      });
    }
  } finally {
    closeSync(fd);
  }
}

const VERIFY_WORKER_SCRIPT = `
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parentPort } from "node:worker_threads";

const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK || 0);
const IS_WIN = process.platform === "win32";
const buf = Buffer.allocUnsafe(65536);

function verifyOne(tuple) {
  const full = tuple[0];
  const size = tuple[1];
  const expectedMode = tuple[2];
  const innerDigest = tuple[3];
  let fd;
  try {
    fd = openSync(full, FLAGS);
  } catch (error) {
    const code = error && error.code;
    if (code === "ELOOP") return { reason: "symlink" };
    if (code === "ENOENT") return { reason: "missing" };
    return {
      reason: "io-error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { reason: "not-regular" };
    if (st.size !== size) {
      return { reason: "size-changed", foundSize: st.size };
    }
    if (!IS_WIN && (st.mode & 0o7777) !== expectedMode) {
      return { reason: "mode-changed" };
    }
    const hash = createHash("sha512");
    if (st.size > 0) {
      let pos = 0;
      for (;;) {
        const bytesRead = readSync(fd, buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    }
    if (hash.digest("hex") !== innerDigest) {
      return { reason: "content-changed" };
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

parentPort.on("message", (msg) => {
  const { chunkId, tuples } = msg;
  for (let i = 0; i < tuples.length; i += 1) {
    const failure = verifyOne(tuples[i]);
    if (failure !== null) {
      parentPort.postMessage({ ok: false, chunkId, offset: i, ...failure });
      return;
    }
  }
  parentPort.postMessage({ ok: true, chunkId });
});
`;

const VERIFY_CHUNK_SIZE = 128;
const VERIFY_WORKER_THRESHOLD = 256;

/**
 * Streaming worker-thread pool for manifest file verification.
 * Walks can enqueue tasks per context immediately so worker threads hash
 * compact tuples in parallel while remaining contexts are still being walked.
 */
export class FileVerifyPool {
  private readonly pending: FileVerifyTask[] = [];
  private readonly chunks: FileVerifyTask[][] = [];
  private readonly workers: Worker[] = [];
  private readonly idleWorkers: Worker[] = [];
  private readonly maxWorkers: number;
  private nextChunk = 0;
  private completedChunks = 0;
  private totalTasks = 0;
  private started = false;
  private failed = false;
  private failure: unknown;
  private waiter:
    { resolve: () => void; reject: (error: unknown) => void } | undefined;
  private finished = false;

  constructor(maxWorkers = Math.min(8, Math.max(2, availableParallelism()))) {
    this.maxWorkers = maxWorkers;
  }

  enqueue(tasks: readonly FileVerifyTask[]): void {
    if (this.failed || this.finished || tasks.length === 0) return;
    for (let i = 0; i < tasks.length; i += 1) {
      this.pending.push(tasks[i]!);
    }
    this.totalTasks += tasks.length;
    if (this.pending.length >= VERIFY_CHUNK_SIZE) {
      this.flushChunks(false);
    }
    if (this.started) {
      this.ensureWorkers();
      this.drain();
    } else if (this.chunks.length > 0 && this.totalTasks >= VERIFY_CHUNK_SIZE) {
      this.started = true;
      this.ensureWorkers();
      this.drain();
    }
  }

  private flushChunks(flushRemainder: boolean): void {
    while (this.pending.length >= VERIFY_CHUNK_SIZE) {
      this.chunks.push(this.pending.splice(0, VERIFY_CHUNK_SIZE));
    }
    if (flushRemainder && this.pending.length > 0) {
      this.chunks.push(this.pending.splice(0, this.pending.length));
    }
  }

  private ensureWorkers(): void {
    const needed = Math.min(this.maxWorkers, this.chunks.length);
    while (this.workers.length < needed) {
      const worker = new Worker(VERIFY_WORKER_SCRIPT, { eval: true });
      this.workers.push(worker);
      worker.on("message", (msg: FileVerifyResponse) => {
        if (this.failed) return;
        if (!msg.ok) {
          const chunk = this.chunks[msg.chunkId];
          const task = chunk?.[msg.offset];
          try {
            if (task === undefined) {
              throw new Error(msg.message ?? "verification worker failed");
            }
            const failureObj: FileVerifyFailure = {
              ok: false,
              reason: msg.reason,
              task,
              ...(msg.foundSize !== undefined
                ? { foundSize: msg.foundSize }
                : {}),
              ...(msg.message !== undefined ? { message: msg.message } : {}),
            };
            throwForFailure(failureObj);
          } catch (error) {
            this.fail(error);
          }
          return;
        }
        this.completedChunks += 1;
        this.idleWorkers.push(worker);
        this.drain();
        this.checkDone();
      });
      worker.on("error", (error) => this.fail(error));
      worker.on("exit", (code) => {
        if (!this.failed && !this.finished && code !== 0) {
          this.fail(new Error(`verification worker exited with code ${code}`));
        }
      });
      this.idleWorkers.push(worker);
    }
  }

  private drain(): void {
    if (this.failed) return;
    while (this.idleWorkers.length > 0 && this.nextChunk < this.chunks.length) {
      const worker = this.idleWorkers.pop()!;
      const chunkId = this.nextChunk;
      this.nextChunk += 1;
      const chunk = this.chunks[chunkId]!;
      const tuples: CompactVerifyTuple[] = new Array(chunk.length);
      for (let i = 0; i < chunk.length; i += 1) {
        const t = chunk[i]!;
        tuples[i] = [t.full, t.size, t.expectedMode, t.innerDigest];
      }
      worker.postMessage({ chunkId, tuples });
    }
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.failure = error;
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(error);
  }

  private checkDone(): void {
    if (
      this.finished &&
      !this.failed &&
      this.waiter !== undefined &&
      this.completedChunks === this.chunks.length
    ) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve();
    }
  }

  async finish(): Promise<void> {
    if (this.failed) {
      await this.abort();
      throw this.failure;
    }
    if (this.finished) return;
    this.finished = true;

    if (!this.started && this.totalTasks < VERIFY_WORKER_THRESHOLD) {
      const readBuffer = Buffer.allocUnsafe(65536);
      try {
        for (const chunk of this.chunks) {
          for (let i = 0; i < chunk.length; i += 1) {
            verifyFileTaskSync(chunk[i]!, readBuffer);
          }
        }
        for (let i = 0; i < this.pending.length; i += 1) {
          verifyFileTaskSync(this.pending[i]!, readBuffer);
          if ((i & 127) === 127) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
      } finally {
        this.pending.length = 0;
        this.chunks.length = 0;
      }
      return;
    }

    this.flushChunks(true);
    if (this.completedChunks === this.chunks.length) {
      await this.abort();
      return;
    }
    this.started = true;
    this.ensureWorkers();
    try {
      await new Promise<void>((resolve, reject) => {
        this.waiter = { resolve, reject };
        this.drain();
        this.checkDone();
      });
    } finally {
      await this.abort();
    }
  }

  async abort(): Promise<void> {
    this.finished = true;
    if (this.workers.length === 0) return;
    const toClose = this.workers.splice(0, this.workers.length);
    this.idleWorkers.length = 0;
    await Promise.all(toClose.map((worker) => worker.terminate()));
  }
}

/** Verify collected manifest files in parallel across worker threads. */
export async function verifyFileTasksBatch(
  tasks: readonly FileVerifyTask[],
): Promise<void> {
  if (tasks.length === 0) return;
  const pool = new FileVerifyPool();
  pool.enqueue(tasks);
  await pool.finish();
}

export type VerifyRealizationOptions = {
  store: Store;
  graph: GraphDoc;
  rootKey: string;
  contextId: string;
  realizationDirs?: ReadonlyMap<string, string>;
  byKey?: ReadonlyMap<string, GraphNode>;
  contextByKey?: ReadonlyMap<string, string>;
  /** True only when the caller already validated every realizationDirs entry. */
  directoriesValidated?: boolean;
  /** Reusable read buffer owned by the caller/worker to avoid per-file allocs. */
  readBuffer?: Buffer;
  /** When supplied, manifest file checks are queued for parallel batch verification. */
  collectFileTasks?: FileVerifyTask[];
  /** Optional pre-parsed source manifests keyed by sourceId to avoid redundant disk reads. */
  manifestCache?: ReadonlyMap<string, SourceManifestDoc>;
};

export async function verifyRealization(
  options: VerifyRealizationOptions,
): Promise<void> {
  const { store, graph, rootKey, contextId } = options;
  let byKey = options.byKey;
  let contextByKey = options.contextByKey;
  if (byKey === undefined || contextByKey === undefined) {
    const computed = computeContextIds(graph);
    byKey = byKey ?? computed.byKey;
    contextByKey = contextByKey ?? computed.contextByKey;
  }
  const node = byKey.get(rootKey);
  if (node === undefined) throw internal(`unknown context root ${rootKey}`);
  if (contextByKey.get(rootKey) !== contextId) {
    throw internal(`context mismatch: ${rootKey} is not ${contextId}`);
  }
  const directories =
    options.realizationDirs ??
    selectRealizationDirs(store, graph, contextByKey);
  if (options.directoriesValidated !== true) {
    for (const candidate of graph.nodes) {
      const directory = directories.get(candidate.key);
      if (
        directory === undefined ||
        !validRealizationDirectory(
          store,
          contextByKey.get(candidate.key)!,
          directory,
        )
      )
        throw internal("invalid realization instance directory mapping");
    }
  }
  const checker = new RealizationChecker(
    store,
    node,
    contextId,
    directories,
    byKey,
    options.readBuffer,
    options.collectFileTasks,
    options.manifestCache,
  );
  await checker.run();
}

type SlotMap = Map<string, string>;

class RealizationChecker {
  private readonly store: Store;
  private readonly node: GraphNode;
  private readonly contextId: string;
  private readonly contextDir: string;
  private readonly modulesDir: string;
  private readonly packageDir: string;
  private readonly byKey: ReadonlyMap<string, GraphNode>;
  private readonly directories: ReadonlyMap<string, string>;
  private readonly readBuffer: Buffer;
  private readonly collectFileTasks: FileVerifyTask[] | undefined;
  private readonly manifestCache:
    ReadonlyMap<string, SourceManifestDoc> | undefined;
  /** Absolute nested/sibling link path -> exact expected target text. */
  private readonly expectedLinks: SlotMap = new Map();
  /** Edge names routed into the package's nested node_modules slot. */
  private readonly nestedEdges = new Set<string>();
  /** Manifest path (posix, relative) -> entry. */
  private readonly manifestByPath = new Map<string, ManifestEntry>();
  /** Relative posix dirs allowed without a manifest listing (ancestors). */
  private readonly allowedDirs = new Set<string>([""]);

  constructor(
    store: Store,
    node: GraphNode,
    contextId: string,
    directories: ReadonlyMap<string, string>,
    byKey: ReadonlyMap<string, GraphNode>,
    readBuffer?: Buffer,
    collectFileTasks?: FileVerifyTask[],
    manifestCache?: ReadonlyMap<string, SourceManifestDoc>,
  ) {
    this.store = store;
    this.node = node;
    this.contextId = contextId;
    this.directories = directories;
    this.contextDir = directories.get(node.key)!;
    this.modulesDir = path.join(this.contextDir, "node_modules");
    this.packageDir = packageDirIn(this.contextDir, node.name);
    this.byKey = byKey;
    this.readBuffer = readBuffer ?? Buffer.allocUnsafe(65536);
    this.collectFileTasks = collectFileTasks;
    this.manifestCache = manifestCache;
  }

  async run(): Promise<void> {
    await this.checkRealDir(this.contextDir, "context directory");
    const top = await this.readDir(this.contextDir, "context directory");
    if (top.length !== 1 || top[0] !== "node_modules") {
      throw this.corrupt("unexpected entries in context directory", {
        entries: top,
      });
    }
    await this.checkRealDir(this.modulesDir, "node_modules directory");
    await this.checkRealDir(this.packageDir, "package directory");
    const manifest = await this.readManifest();
    for (const entry of manifest) this.manifestByPath.set(entry.path, entry);
    this.planLinks();
    await this.checkManifestEntries();
    await this.checkLinkSlots();
    await this.checkNoExtras();
  }

  private corrupt(
    reason: string,
    detail: Record<string, unknown> = {},
  ): ZyrkError {
    return new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `stored realization failed verification: ${reason}`,
      {
        detail: {
          context: this.contextId,
          node: this.node.key,
          path: this.contextDir,
          ...detail,
        },
        remedy:
          "run zyrk repair for the affected project; shared realizations must never be edited or removed in place",
      },
    );
  }

  private async checkRealDir(dir: string, what: string): Promise<void> {
    let stat;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (isErrno(error, "ENOENT"))
        throw this.corrupt(`${what} is missing`, { dir });
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw this.corrupt(`${what} is not a real directory`, { dir });
    }
    if (process.platform !== "win32" && (stat.mode & 0o7222) !== 0) {
      throw this.corrupt(`${what} has unsafe permissions`, { dir });
    }
  }

  private async readDir(dir: string, what: string): Promise<string[]> {
    try {
      return [...readdirSync(dir)].sort();
    } catch (error) {
      if (isErrno(error, "ENOENT"))
        throw this.corrupt(`${what} is missing`, { dir });
      throw error;
    }
  }

  private async readManifest(): Promise<ManifestEntry[]> {
    let doc = this.manifestCache?.get(this.node.sourceId);
    if (doc === undefined) {
      try {
        doc = await readSourceManifest(this.store, this.node.sourceId);
      } catch (error) {
        throw this.corrupt("source manifest is missing or invalid", {
          sourceId: this.node.sourceId,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const manifest = doc.manifest;
    if (
      manifest.name !== this.node.name ||
      manifest.version !== this.node.version
    ) {
      throw this.corrupt("source identity does not match the recorded node", {
        expected: this.node.key,
        found: `${manifest.name}@${manifest.version}`,
      });
    }
    return manifest.entries;
  }

  /**
   * Replicate the link planner exactly: sibling slots at the context's
   * node_modules, nested slots under the package when the name collides
   * with the package itself or an earlier edge (SPEC 10.1.1).
   */
  private planLinks(): void {
    const siblingNames = new Set<string>([this.node.name]);
    for (const edge of this.node.edges) {
      const dependency = this.byKey.get(edge.target);
      if (dependency === undefined)
        throw internal(`edge ${edge.name} has no resolved node`);
      const targetText = packageDirIn(
        this.directories.get(edge.target)!,
        dependency.name,
      );
      const nested = siblingNames.has(edge.name);
      if (nested) this.nestedEdges.add(edge.name);
      const linkPath = nested
        ? path.join(this.packageDir, "node_modules", ...edge.name.split("/"))
        : path.join(this.modulesDir, ...edge.name.split("/"));
      if (this.expectedLinks.has(linkPath))
        throw internal(`duplicate link slot for ${edge.name}`);
      this.expectedLinks.set(linkPath, targetText);
      siblingNames.add(edge.name);
    }
  }

  private async checkManifestEntries(): Promise<void> {
    for (const entry of this.manifestByPath.values()) {
      const full = path.join(this.packageDir, ...entry.path.split("/"));
      if (this.expectedLinks.has(full)) {
        throw this.corrupt("bundled content collides with a dependency slot", {
          path: entry.path,
        });
      }
      if (entry.type === "file") {
        const task: FileVerifyTask = {
          full,
          size: entry.size,
          expectedMode: committedMode(entry.mode),
          innerDigest: entry.innerDigest,
          nodeKey: this.node.key,
          contextId: this.contextId,
          contextDir: this.contextDir,
          entryPath: entry.path,
        };
        if (this.collectFileTasks !== undefined) {
          this.collectFileTasks.push(task);
        } else {
          verifyFileTaskSync(task, this.readBuffer);
        }
        continue;
      }
      let stat;
      try {
        stat = lstatSync(full);
      } catch (error) {
        if (isErrno(error, "ENOENT"))
          throw this.corrupt("manifest file is missing", { path: entry.path });
        throw error;
      }
      switch (entry.type) {
        case "dir":
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw this.corrupt("manifest directory is not a real directory", {
              path: entry.path,
            });
          }
          if (process.platform !== "win32" && (stat.mode & 0o7222) !== 0) {
            throw this.corrupt("manifest directory has unsafe permissions", {
              path: entry.path,
            });
          }
          break;
        case "symlink": {
          if (!stat.isSymbolicLink()) {
            throw this.corrupt("manifest symlink is not a link", {
              path: entry.path,
            });
          }
          const target = readlinkSync(full);
          if (target !== entry.target) {
            throw this.corrupt("manifest symlink target changed", {
              path: entry.path,
            });
          }
          break;
        }
      }
    }
  }

  private async checkLinkSlots(): Promise<void> {
    for (const [linkPath, expected] of this.expectedLinks) {
      let stat;
      try {
        stat = lstatSync(linkPath);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          throw this.corrupt("dependency link is missing", { link: linkPath });
        }
        throw error;
      }
      if (!stat.isSymbolicLink()) {
        throw this.corrupt("dependency slot is not a link", { link: linkPath });
      }
      const target = readlinkSync(linkPath);
      if (target !== expected) {
        throw this.corrupt("dependency link target changed", {
          link: linkPath,
        });
      }
    }
  }

  private async checkNoExtras(): Promise<void> {
    for (const entry of this.manifestByPath.keys()) {
      this.allowAncestors(entry);
    }
    for (const linkPath of this.expectedLinks.keys()) {
      const rel = path
        .relative(this.packageDir, linkPath)
        .split(path.sep)
        .join("/");
      if (rel !== "" && rel !== ".." && !rel.startsWith("../")) {
        this.allowAncestors(rel);
      }
    }
    this.walkPackageDirSync(this.packageDir, "");
    const top = await this.readDir(this.modulesDir, "node_modules directory");
    const expectedTop = new Set<string>();
    expectedTop.add(this.node.name.split("/")[0] ?? "");
    for (const edge of this.node.edges) {
      const first = edge.name.split("/")[0] ?? "";
      if (!this.isNested(edge.name)) expectedTop.add(first);
    }
    for (const name of top) {
      if (!expectedTop.has(name)) {
        throw this.corrupt("unexpected entry in node_modules directory", {
          entry: name,
        });
      }
    }
    const scopes = new Set<string>();
    const selfTop = this.node.name.split("/")[0] ?? "";
    for (const edge of this.node.edges) {
      if (this.isNested(edge.name)) continue;
      const segments = edge.name.split("/");
      if (segments.length === 2 && segments[0] !== selfTop && segments[0]) {
        scopes.add(segments[0]);
      }
    }
    if (selfTop.startsWith("@")) scopes.add(selfTop);
    for (const scope of scopes) await this.checkScopeDir(scope);
  }

  /** True when the edge routes to a nested slot under the package. */
  private isNested(edgeName: string): boolean {
    return this.nestedEdges.has(edgeName);
  }

  private async checkScopeDir(scope: string): Promise<void> {
    const dir = path.join(this.modulesDir, scope);
    let stat;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (isErrno(error, "ENOENT"))
        throw this.corrupt("scoped directory is missing", { scope });
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw this.corrupt("scoped directory is not a real directory", { scope });
    }
    if (process.platform !== "win32" && (stat.mode & 0o7222) !== 0) {
      throw this.corrupt("scoped directory has unsafe permissions", { scope });
    }
    const expected = new Set<string>();
    const pushChild = (name: string): void => {
      const segments = name.split("/");
      if (segments[0] === scope && segments[1] !== undefined)
        expected.add(segments[1]);
    };
    pushChild(this.node.name);
    for (const edge of this.node.edges) {
      if (!this.isNested(edge.name)) pushChild(edge.name);
    }
    const actual = await this.readDir(dir, "scoped directory");
    for (const name of actual) {
      if (!expected.has(name)) {
        throw this.corrupt("unexpected entry in scoped directory", {
          scope,
          entry: name,
        });
      }
    }
    for (const name of expected) {
      if (!actual.includes(name))
        throw this.corrupt("scoped entry is missing", { scope, entry: name });
    }
  }

  private allowAncestors(relative: string): void {
    const segments = relative.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      this.allowedDirs.add(segments.slice(0, depth).join("/"));
    }
  }

  private walkPackageDirSync(dir: string, relative: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch (error) {
      if (isErrno(error, "ENOENT"))
        throw this.corrupt("package directory is missing", { dir });
      throw error;
    }
    for (const dirent of entries) {
      const name = dirent.name;
      const rel = relative === "" ? name : `${relative}/${name}`;
      const full = path.join(dir, name);
      if (this.expectedLinks.has(full)) continue;
      if (dirent.isSymbolicLink()) {
        if (!this.manifestByPath.has(rel)) {
          throw this.corrupt("unexpected symlink in package directory", {
            path: rel,
          });
        }
        continue;
      }
      if (dirent.isFile()) {
        if (!this.manifestByPath.has(rel)) {
          throw this.corrupt("unexpected file in package directory", {
            path: rel,
          });
        }
        continue;
      }
      if (dirent.isDirectory()) {
        const entry = this.manifestByPath.get(rel);
        if (entry !== undefined && entry.type !== "dir") {
          throw this.corrupt("package entry changed type", { path: rel });
        }
        if (entry === undefined && !this.allowedDirs.has(rel)) {
          throw this.corrupt("unexpected directory in package directory", {
            path: rel,
          });
        }
        const stat = lstatSync(full);
        if (process.platform !== "win32" && (stat.mode & 0o7222) !== 0) {
          throw this.corrupt("package directory has unsafe permissions", {
            path: rel,
          });
        }
        this.walkPackageDirSync(full, rel);
        continue;
      }
      if (
        dirent.isFIFO() ||
        dirent.isSocket() ||
        dirent.isBlockDevice() ||
        dirent.isCharacterDevice()
      ) {
        throw this.corrupt("unsupported entry type in package directory", {
          path: rel,
        });
      }
      // DT_UNKNOWN fallback for filesystems that omit dirent types.
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        if (!this.manifestByPath.has(rel)) {
          throw this.corrupt("unexpected symlink in package directory", {
            path: rel,
          });
        }
        continue;
      }
      if (stat.isDirectory()) {
        const entry = this.manifestByPath.get(rel);
        if (entry !== undefined && entry.type !== "dir") {
          throw this.corrupt("package entry changed type", { path: rel });
        }
        if (entry === undefined && !this.allowedDirs.has(rel)) {
          throw this.corrupt("unexpected directory in package directory", {
            path: rel,
          });
        }
        if (process.platform !== "win32" && (stat.mode & 0o7222) !== 0) {
          throw this.corrupt("package directory has unsafe permissions", {
            path: rel,
          });
        }
        this.walkPackageDirSync(full, rel);
        continue;
      }
      if (stat.isFile()) {
        if (!this.manifestByPath.has(rel)) {
          throw this.corrupt("unexpected file in package directory", {
            path: rel,
          });
        }
        continue;
      }
      throw this.corrupt("unsupported entry type in package directory", {
        path: rel,
      });
    }
  }
}

function internal(message: string): ZyrkError {
  return new ZyrkError("ZYRK_INTERNAL", message);
}

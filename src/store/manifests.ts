import { constants } from "node:fs";
import { link as fsLink, open, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { ZyrkError } from "../errors.ts";
import { chaseSymlinkChain } from "../extract/tarball.ts";
import {
  manifestHashOf,
  objectIdOf,
  sourceIdOf,
  type ModeClass,
} from "../util/hash.ts";
import {
  ensureDirWithMode,
  fsyncDir,
  isErrno,
  randomTempName,
} from "../util/fsx.ts";
import {
  EXTRACTION_POLICY_VERSION,
  OBJECT_KEY_SCHEME,
  SOURCE_MANIFEST_SCHEMA_VERSION,
} from "../version.ts";
import { Store } from "./layout.ts";
import { assertRealStoreDirectory } from "./objects.ts";

/**
 * Source manifests (SPEC 8.3): the canonical description of what a verified
 * package contains. The manifest content block is hashed; provenance
 * (verification time, fetch tool, archive size) is deliberately outside the
 * hash so identity does not move when only observation time changes.
 */

export type ManifestFileEntry = {
  path: string;
  type: "file";
  mode: ModeClass;
  size: number;
  innerDigest: string;
  objectId: string;
};

export type ManifestDirEntry = {
  path: string;
  type: "dir";
};

export type ManifestSymlinkEntry = {
  path: string;
  type: "symlink";
  target: string;
};

export type ManifestEntry =
  ManifestFileEntry | ManifestDirEntry | ManifestSymlinkEntry;

export type SourceManifestContent = {
  schemaVersion: number;
  sourceId: string;
  sourceType: "registry";
  name: string;
  version: string;
  /** Credential-free registry URL. */
  origin: string;
  /** SRI of the archive the source was extracted from. */
  integrity: string;
  extractionPolicyVersion: number;
  /** Canonically ordered by `path` (code-unit order). */
  entries: ManifestEntry[];
  totals: {
    files: number;
    dirs: number;
    symlinks: number;
    logicalBytes: number;
  };
  security: {
    /** Deterministic outcome codes, sorted. */
    outcomes: string[];
  };
};

export type SourceManifestProvenance = {
  verifiedAt: string;
  tool: { name: string; version: string };
  archiveBytes: number;
};

export type SourceManifestDoc = {
  manifest: SourceManifestContent;
  manifestHash: string;
  provenance: SourceManifestProvenance;
};

/**
 * Validate a sourceId before using it in filesystem paths. The sourceId format
 * is `src1_` followed by exactly 40 lowercase hex characters (SHA-512 digest
 * truncated to 40 chars). Any other value could be a path traversal attempt
 * and is rejected.
 */
function validateSourceId(sourceId: string): void {
  if (typeof sourceId !== "string" || !/^src1_[0-9a-f]{40}$/.test(sourceId)) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `Invalid source identity: ${sourceId}`,
      {
        detail: { sourceId },
        remedy:
          "Remove the damaged source directory and re-fetch it; source IDs must match the format src1_<40 hex chars>",
      },
    );
  }
}

export function sourceManifestPath(store: Store, sourceId: string): string {
  validateSourceId(sourceId);
  return path.join(store.paths.sourcesDir, sourceId, "manifest.json");
}

export function buildManifestDoc(
  manifest: SourceManifestContent,
  provenance: SourceManifestProvenance,
): SourceManifestDoc {
  return { manifest, manifestHash: manifestHashOf(manifest), provenance };
}

/**
 * Persist a source manifest. An existing manifest with the same hash is
 * reused; an existing manifest with a different hash for the same source
 * identity is corruption and fails loudly (the same digest must never
 * describe different committed bytes, I-001).
 */
export async function writeSourceManifest(
  store: Store,
  doc: SourceManifestDoc,
): Promise<{ created: boolean }> {
  const target = sourceManifestPath(store, doc.manifest.sourceId);
  const sourceDir = path.dirname(target);
  await assertRealStoreDirectory(store.paths.sourcesDir);
  await ensureDirWithMode(sourceDir, 0o700);
  const reuseOrReject = async (): Promise<{ created: boolean }> => {
    const existing = await readSourceManifest(store, doc.manifest.sourceId);
    if (existing.manifestHash !== doc.manifestHash) {
      throw new ZyrkError(
        "ZYRK_STORE_CORRUPT",
        `source ${doc.manifest.sourceId} already committed with different content`,
        {
          detail: { sourceId: doc.manifest.sourceId, path: target },
          remedy:
            "run `zyrk store verify --full`; if the manifest is damaged, remove the source and re-fetch it",
        },
      );
    }
    return { created: false };
  };
  const temp = randomTempName(sourceDir, "manifest");
  try {
    const handle = await open(temp, "wx", 0o444);
    try {
      await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`);
      if (process.platform !== "win32") await handle.chmod(0o444);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fsLink(temp, target);
    } catch (error) {
      if (isErrno(error, "EEXIST")) return await reuseOrReject();
      throw error;
    }
    await fsyncDir(sourceDir);
    return { created: true };
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function readSourceManifest(
  store: Store,
  sourceId: string,
): Promise<SourceManifestDoc> {
  const target = sourceManifestPath(store, sourceId);
  await assertRealStoreDirectory(store.paths.sourcesDir);
  await assertRealStoreDirectory(path.dirname(target));
  let text: string;
  let handle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error("manifest is not a regular file");
      }
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `source manifest is unreadable: ${sourceId}`,
      {
        detail: { sourceId, path: target },
        remedy:
          "re-fetch the source; if it recurs, run `zyrk store verify --full`",
        cause: error,
      },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `source manifest is not valid JSON: ${sourceId}`,
      {
        detail: { sourceId, path: target },
        remedy: "remove the damaged source directory and re-fetch it",
        cause: error,
      },
    );
  }

  const doc = validateManifestDoc(parsed, sourceId, target);
  const recomputed = manifestHashOf(doc.manifest);
  if (recomputed !== doc.manifestHash) {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `source manifest hash mismatch: ${sourceId}`,
      {
        detail: {
          sourceId,
          path: target,
          expected: doc.manifestHash,
          recomputed,
        },
        remedy:
          "quarantine and re-fetch this source; the stored manifest does not match its recorded digest",
      },
    );
  }
  return doc;
}

const MANIFEST_WORKER_SCRIPT = `
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parentPort } from "node:worker_threads";

const SCHEMA_VER = ${JSON.stringify(SOURCE_MANIFEST_SCHEMA_VERSION)};
const EXTRACT_VER = ${JSON.stringify(EXTRACTION_POLICY_VERSION)};
const OBJ_SCHEME = ${JSON.stringify(OBJECT_KEY_SCHEME)};
const IS_WIN = process.platform === "win32";
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\\/)?[a-z0-9][a-z0-9._-]*$/;
const HEX128_RE = /^[0-9a-f]{128}$/;
const DRIVE_RE = /^[A-Za-z]:/;

function sha512(data) {
  return createHash("sha512").update(data).digest("hex");
}

function writeCanonical(value, out, depth) {
  if (depth > 200) throw new TypeError("canonicalJson depth exceeded");
  if (value === null) { out.push("null"); return; }
  const t = typeof value;
  if (t === "boolean") { out.push(value ? "true" : "false"); return; }
  if (t === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    out.push(JSON.stringify(value));
    return;
  }
  if (t === "string") { out.push(JSON.stringify(value)); return; }
  if (t === "object") {
    if (Array.isArray(value)) {
      out.push("[");
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) out.push(",");
        writeCanonical(value[i], out, depth + 1);
      }
      out.push("]");
      return;
    }
    const keys = Object.keys(value);
    let sorted = true;
    for (let i = 1; i < keys.length; i += 1) {
      if (keys[i - 1] > keys[i]) { sorted = false; break; }
    }
    if (!sorted) keys.sort();
    out.push("{");
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = value[k];
      if (v === undefined) throw new TypeError("undefined value");
      if (!first) out.push(",");
      first = false;
      out.push(JSON.stringify(k), ":");
      writeCanonical(v, out, depth + 1);
    }
    out.push("}");
    return;
  }
  throw new TypeError("unsupported type");
}

function canonicalJson(value) {
  const out = [];
  writeCanonical(value, out, 0);
  return out.join("");
}

function objectIdOf(modeClass, innerDigest) {
  return sha512(Buffer.concat([
    Buffer.from(OBJ_SCHEME + "\\u0000" + modeClass + "\\u0000", "utf8"),
    Buffer.from(innerDigest, "ascii"),
  ]));
}

function sourceIdOf(m) {
  return "src1_" + sha512(canonicalJson({
    sourceType: "registry",
    name: m.name,
    version: m.version,
    origin: m.origin,
    integrity: m.integrity,
    extractionPolicyVersion: EXTRACT_VER,
  })).slice(0, 40);
}

function validatePath(p) {
  if (p.includes("\\0")) return "path contains NUL";
  if (p.includes("\\\\")) return "path contains backslash";
  if (p.startsWith("/")) return "path is absolute";
  if (DRIVE_RE.test(p)) return "path has a drive letter";
  const segs = p.split("/");
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i];
    if (s === "" || s === "." || s === "..") return "path has unsafe segments: " + p;
  }
  return null;
}

function validateSymlink(target, entryPath) {
  if (target.includes("\\0")) return "symlink target contains NUL: " + entryPath;
  if (target.startsWith("/")) return "symlink target is absolute: " + entryPath;
  if (target.includes("\\\\")) return "symlink target contains backslash: " + entryPath;
  if (DRIVE_RE.test(target)) return "symlink target escapes: " + entryPath;
  let level = entryPath.split("/").length - 1;
  const segs = target.split("/");
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i];
    if (s === "" || s === ".") continue;
    if (s === "..") {
      level -= 1;
      if (level < 0) return "symlink target escapes the package root: " + entryPath;
      continue;
    }
    level += 1;
  }
  return null;
}

function readOne(sourceId, target) {
  const dir = path.dirname(target);
  let ds;
  try {
    ds = lstatSync(dir);
    if (!ds.isDirectory() || ds.isSymbolicLink()) {
      return { ok: false, sourceId, target, reason: "store directory is unsafe" };
    }
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      return { ok: false, sourceId, target, reason: "source directory is unreadable", detail: e && e.message };
    }
  }
  let fd;
  let text;
  try {
    fd = openSync(target, OPEN_FLAGS);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return { ok: false, sourceId, target, reason: "manifest is not a regular file" };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return { ok: false, sourceId, target, reason: "unreadable", detail: e && e.message };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, sourceId, target, reason: "invalid JSON" };
  }
  if (typeof doc !== "object" || doc === null) return { ok: false, sourceId, target, reason: "not an object" };
  const m = doc.manifest;
  if (typeof m !== "object" || m === null) return { ok: false, sourceId, target, reason: "missing manifest block" };
  if (m.schemaVersion !== SCHEMA_VER) return { ok: false, sourceId, target, reason: "unsupported schema version" };
  if (m.sourceId !== sourceId) return { ok: false, sourceId, target, reason: "source id does not match its directory" };
  if (m.sourceType !== "registry") return { ok: false, sourceId, target, reason: "unsupported source type" };
  if (typeof m.name !== "string" || m.name === "" || m.name.length > 214 || !NAME_RE.test(m.name)) {
    return { ok: false, sourceId, target, reason: "invalid package name" };
  }
  if (typeof m.version !== "string" || m.version === "") return { ok: false, sourceId, target, reason: "missing version" };
  if (typeof m.origin !== "string") return { ok: false, sourceId, target, reason: "missing origin" };
  try {
    const u = new URL(m.origin);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
      return { ok: false, sourceId, target, reason: "unsafe origin" };
    }
  } catch {
    return { ok: false, sourceId, target, reason: "invalid origin" };
  }
  if (typeof m.integrity !== "string") return { ok: false, sourceId, target, reason: "missing integrity" };
  if (typeof m.extractionPolicyVersion !== "number") return { ok: false, sourceId, target, reason: "missing extraction policy version" };
  if (m.extractionPolicyVersion === EXTRACT_VER && sourceIdOf(m) !== sourceId) {
    return { ok: false, sourceId, target, reason: "source id does not match recorded source identity fields" };
  }
  const entries = m.entries;
  if (!Array.isArray(entries)) return { ok: false, sourceId, target, reason: "entries is not an array" };
  let prev = null;
  let files = 0, dirs = 0, symlinks = 0, logicalBytes = 0;
  const entryTypes = new Map();
  let hasSymlinks = false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null) return { ok: false, sourceId, target, reason: "entry is not an object" };
    const ep = entry.path;
    if (typeof ep !== "string" || ep === "") return { ok: false, sourceId, target, reason: "entry path missing" };
    const perr = validatePath(ep);
    if (perr !== null) return { ok: false, sourceId, target, reason: perr };
    if (prev !== null && !(prev < ep)) return { ok: false, sourceId, target, reason: "entries are not canonically ordered" };
    prev = ep;
    if (entry.type === "file") {
      files += 1;
      if (typeof entry.innerDigest !== "string" || !HEX128_RE.test(entry.innerDigest)) return { ok: false, sourceId, target, reason: "file entry has invalid digest: " + ep };
      if (typeof entry.objectId !== "string" || !HEX128_RE.test(entry.objectId)) return { ok: false, sourceId, target, reason: "file entry has invalid object id: " + ep };
      if (typeof entry.size !== "number" || !Number.isInteger(entry.size) || entry.size < 0) return { ok: false, sourceId, target, reason: "file entry has invalid size: " + ep };
      if (entry.mode !== "plain" && entry.mode !== "exec") return { ok: false, sourceId, target, reason: "file entry has invalid mode: " + ep };
      if (objectIdOf(entry.mode, entry.innerDigest) !== entry.objectId) return { ok: false, sourceId, target, reason: "file entry object id disagrees with digest/mode: " + ep };
      logicalBytes += entry.size;
      entryTypes.set(ep, "file");
    } else if (entry.type === "dir") {
      dirs += 1;
      entryTypes.set(ep, "dir");
    } else if (entry.type === "symlink") {
      symlinks += 1;
      hasSymlinks = true;
      if (typeof entry.target !== "string" || entry.target === "") return { ok: false, sourceId, target, reason: "symlink entry has invalid target: " + ep };
      const serr = validateSymlink(entry.target, ep);
      if (serr !== null) return { ok: false, sourceId, target, reason: serr };
      entryTypes.set(ep, "symlink");
    } else {
      return { ok: false, sourceId, target, reason: "entry has unknown type at " + ep };
    }
  }
  for (const ep of entryTypes.keys()) {
    const segs = ep.split("/");
    let anc = "";
    for (let i = 0; i < segs.length - 1; i += 1) {
      anc = anc === "" ? segs[i] : anc + "/" + segs[i];
      const ex = entryTypes.get(anc);
      if (ex !== undefined && ex !== "dir") {
        return { ok: false, sourceId, target, reason: "entry ancestor collides with non-directory: " + anc };
      }
    }
  }
  const t = m.totals;
  if (typeof t !== "object" || t === null) return { ok: false, sourceId, target, reason: "missing totals" };
  if (t.files !== files || t.dirs !== dirs || t.symlinks !== symlinks || t.logicalBytes !== logicalBytes) {
    return { ok: false, sourceId, target, reason: "totals do not match entries" };
  }
  const sec = m.security;
  if (typeof sec !== "object" || sec === null || !Array.isArray(sec.outcomes) || !sec.outcomes.every((o) => typeof o === "string")) {
    return { ok: false, sourceId, target, reason: "security outcomes malformed" };
  }
  if (typeof doc.manifestHash !== "string" || !HEX128_RE.test(doc.manifestHash)) {
    return { ok: false, sourceId, target, reason: "missing manifest hash" };
  }
  if (typeof doc.provenance !== "object" || doc.provenance === null || Array.isArray(doc.provenance)) {
    return { ok: false, sourceId, target, reason: "missing provenance" };
  }
  let recomputed;
  try {
    recomputed = sha512(canonicalJson(m));
  } catch {
    return { ok: false, sourceId, target, reason: "hash serialization failed" };
  }
  if (recomputed !== doc.manifestHash) {
    return { ok: false, sourceId, target, reason: "hash mismatch" };
  }
  return { ok: true, sourceId, doc, hasSymlinks };
}

parentPort.on("message", (msg) => {
  const results = [];
  for (let i = 0; i < msg.items.length; i += 1) {
    const [sourceId, target] = msg.items[i];
    const r = readOne(sourceId, target);
    if (!r.ok) {
      parentPort.postMessage(r);
      return;
    }
    results.push([sourceId, r.doc, r.hasSymlinks]);
  }
  parentPort.postMessage({ ok: true, results });
});
`;

function validateManifestSymlinkChains(
  doc: SourceManifestDoc,
  sourceId: string,
  target: string,
): void {
  const symlinkMap = new Map<string, string>();
  for (const entry of doc.manifest.entries) {
    if (entry.type === "symlink") symlinkMap.set(entry.path, entry.target);
  }
  for (const [linkPath, linkTarget] of symlinkMap) {
    const chased = chaseSymlinkChain(linkPath, linkTarget, symlinkMap);
    if (chased.escaped || chased.tooDeep) {
      throw new ZyrkError(
        "ZYRK_STORE_CORRUPT",
        `source manifest is invalid (symlink chain escapes or exceeds depth limit: ${linkPath}): ${sourceId}`,
        {
          detail: { sourceId, path: target, reason: linkPath },
          remedy: "remove the damaged source directory and re-fetch it",
        },
      );
    }
  }
}

/**
 * Read, validate, and SHA-512 verify a batch of stored source manifests.
 * Uses bounded worker threads for larger batches while validating `sourcesDir`
 * once on the main thread.
 */
export async function readSourceManifestsBatch(
  store: Store,
  sourceIds: readonly string[],
  onRead?: (sourceId: string, doc: SourceManifestDoc) => void,
): Promise<Map<string, SourceManifestDoc>> {
  const uniqueIds = [...new Set(sourceIds)];
  const out = new Map<string, SourceManifestDoc>();
  if (uniqueIds.length === 0) return out;

  await assertRealStoreDirectory(store.paths.sourcesDir);
  if (uniqueIds.length < 32) {
    for (const id of uniqueIds) {
      const doc = await readSourceManifest(store, id);
      out.set(id, doc);
      onRead?.(id, doc);
    }
    return out;
  }

  const pairs: Array<[string, string]> = uniqueIds.map((id) => [
    id,
    sourceManifestPath(store, id),
  ]);
  const chunkSize = 32;
  const chunks: Array<Array<[string, string]>> = [];
  for (let i = 0; i < pairs.length; i += chunkSize) {
    chunks.push(pairs.slice(i, i + chunkSize));
  }
  const workerCount = Math.min(
    6,
    Math.max(2, availableParallelism()),
    chunks.length,
  );
  const workers: Worker[] = [];
  let nextChunk = 0;
  let completed = 0;
  let settled = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const dispatch = (worker: Worker): void => {
        if (settled || nextChunk >= chunks.length) return;
        const idx = nextChunk;
        nextChunk += 1;
        worker.postMessage({ items: chunks[idx]! });
      };

      for (let i = 0; i < workerCount; i += 1) {
        const worker = new Worker(MANIFEST_WORKER_SCRIPT, { eval: true });
        workers.push(worker);
        worker.on(
          "message",
          (
            msg:
              | {
                  ok: true;
                  results: Array<[string, SourceManifestDoc, boolean]>;
                }
              | {
                  ok: false;
                  sourceId: string;
                  target: string;
                  reason: string;
                },
          ) => {
            if (settled) return;
            if (!msg.ok) {
              fail(
                new ZyrkError(
                  "ZYRK_STORE_CORRUPT",
                  `source manifest is invalid (${msg.reason}): ${msg.sourceId}`,
                  {
                    detail: {
                      sourceId: msg.sourceId,
                      path: msg.target,
                      reason: msg.reason,
                    },
                    remedy:
                      "re-fetch the source; if it recurs, run `zyrk store verify --full`",
                  },
                ),
              );
              return;
            }
            try {
              for (const [id, doc, hasSymlinks] of msg.results) {
                if (hasSymlinks) {
                  validateManifestSymlinkChains(
                    doc,
                    id,
                    sourceManifestPath(store, id),
                  );
                }
                out.set(id, doc);
                onRead?.(id, doc);
              }
            } catch (error) {
              fail(error);
              return;
            }
            completed += 1;
            if (completed === chunks.length) {
              settled = true;
              resolve();
              return;
            }
            dispatch(worker);
          },
        );
        worker.on("error", (error) => fail(error));
        worker.on("exit", (code) => {
          if (!settled && code !== 0) {
            fail(new Error(`manifest worker exited with code ${code}`));
          }
        });
        dispatch(worker);
      }
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  return out;
}

function validateManifestDoc(
  value: unknown,
  sourceId: string,
  target: string,
): SourceManifestDoc {
  function bad(why: string): never {
    throw new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `source manifest is invalid (${why}): ${sourceId}`,
      {
        detail: { sourceId, path: target, reason: why },
        remedy: "remove the damaged source directory and re-fetch it",
      },
    );
  }

  if (typeof value !== "object" || value === null) bad("not an object");
  const doc = value as Record<string, unknown>;
  const manifest = doc["manifest"];
  if (typeof manifest !== "object" || manifest === null)
    bad("missing manifest block");
  const m = manifest as Record<string, unknown>;

  if (m["schemaVersion"] !== SOURCE_MANIFEST_SCHEMA_VERSION)
    bad("unsupported schema version");
  if (m["sourceId"] !== sourceId) bad("source id does not match its directory");
  if (m["sourceType"] !== "registry") bad("unsupported source type");
  if (
    typeof m["name"] !== "string" ||
    m["name"] === "" ||
    m["name"].length > 214 ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(m["name"])
  )
    bad("invalid package name");
  if (typeof m["version"] !== "string" || m["version"] === "")
    bad("missing version");
  if (typeof m["origin"] !== "string") bad("missing origin");
  try {
    const parsedOrigin = new URL(m["origin"] as string);
    if (
      (parsedOrigin.protocol !== "https:" &&
        parsedOrigin.protocol !== "http:") ||
      parsedOrigin.username !== "" ||
      parsedOrigin.password !== "" ||
      parsedOrigin.search !== "" ||
      parsedOrigin.hash !== ""
    ) {
      bad("unsafe origin");
    }
  } catch {
    bad("invalid origin");
  }
  if (typeof m["integrity"] !== "string") bad("missing integrity");
  if (typeof m["extractionPolicyVersion"] !== "number")
    bad("missing extraction policy version");
  if (m["extractionPolicyVersion"] === EXTRACTION_POLICY_VERSION) {
    const expectedSourceId = sourceIdOf({
      sourceType: "registry",
      name: m["name"] as string,
      version: m["version"] as string,
      origin: m["origin"] as string,
      integrity: m["integrity"] as string,
    });
    if (expectedSourceId !== sourceId) {
      bad("source id does not match recorded source identity fields");
    }
  }

  const entries = m["entries"];
  if (!Array.isArray(entries)) bad("entries is not an array");
  let previousPath: string | null = null;
  let files = 0;
  let dirs = 0;
  let symlinks = 0;
  let logicalBytes = 0;
  const entryTypes = new Map<string, string>();
  const symlinkMap = new Map<string, string>();
  for (const rawEntry of entries as unknown[]) {
    if (typeof rawEntry !== "object" || rawEntry === null)
      bad("entry is not an object");
    const entry = rawEntry as Record<string, unknown>;
    const entryPath = entry["path"];
    if (typeof entryPath !== "string" || entryPath === "")
      bad("entry path missing");
    validateManifestPath(entryPath, bad);
    if (previousPath !== null && !(previousPath < entryPath))
      bad("entries are not canonically ordered");
    previousPath = entryPath;

    switch (entry["type"]) {
      case "file": {
        files += 1;
        if (
          typeof entry["innerDigest"] !== "string" ||
          !/^[0-9a-f]{128}$/.test(entry["innerDigest"])
        ) {
          bad(`file entry has invalid digest: ${entryPath}`);
        }
        if (
          typeof entry["objectId"] !== "string" ||
          !/^[0-9a-f]{128}$/.test(entry["objectId"])
        ) {
          bad(`file entry has invalid object id: ${entryPath}`);
        }
        if (
          typeof entry["size"] !== "number" ||
          !Number.isInteger(entry["size"]) ||
          entry["size"] < 0
        ) {
          bad(`file entry has invalid size: ${entryPath}`);
        }
        const mode = entry["mode"];
        if (mode !== "plain" && mode !== "exec")
          bad(`file entry has invalid mode: ${entryPath}`);
        if (
          objectIdOf(mode, entry["innerDigest"] as string) !== entry["objectId"]
        )
          bad(`file entry object id disagrees with digest/mode: ${entryPath}`);
        logicalBytes += entry["size"] as number;
        entryTypes.set(entryPath, "file");
        break;
      }
      case "dir":
        dirs += 1;
        entryTypes.set(entryPath, "dir");
        break;
      case "symlink":
        symlinks += 1;
        if (typeof entry["target"] !== "string" || entry["target"] === "") {
          bad(`symlink entry has invalid target: ${entryPath}`);
        }
        validateSymlinkTarget(entry["target"] as string, entryPath, bad);
        entryTypes.set(entryPath, "symlink");
        symlinkMap.set(entryPath, entry["target"] as string);
        break;
      default:
        bad(`entry has unknown type at ${entryPath}`);
    }
  }
  for (const entryPath of entryTypes.keys()) {
    const segments = entryPath.split("/");
    let ancestor = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      ancestor = ancestor === "" ? segments[i]! : `${ancestor}/${segments[i]!}`;
      const existing = entryTypes.get(ancestor);
      if (existing !== undefined && existing !== "dir") {
        bad(`entry ancestor collides with non-directory: ${ancestor}`);
      }
    }
  }
  for (const [linkPath, linkTarget] of symlinkMap) {
    const chased = chaseSymlinkChain(linkPath, linkTarget, symlinkMap);
    if (chased.escaped || chased.tooDeep) {
      bad(`symlink chain escapes or exceeds depth limit: ${linkPath}`);
    }
  }

  const totals = m["totals"];
  if (typeof totals !== "object" || totals === null) bad("missing totals");
  const t = totals as Record<string, unknown>;
  if (
    t["files"] !== files ||
    t["dirs"] !== dirs ||
    t["symlinks"] !== symlinks ||
    t["logicalBytes"] !== logicalBytes
  ) {
    bad("totals do not match entries");
  }

  const security = m["security"];
  if (typeof security !== "object" || security === null)
    bad("missing security block");
  const outcomes = (security as Record<string, unknown>)["outcomes"];
  if (!Array.isArray(outcomes) || outcomes.some((o) => typeof o !== "string"))
    bad("security outcomes malformed");

  const manifestHash = doc["manifestHash"];
  if (typeof manifestHash !== "string" || !/^[0-9a-f]{128}$/.test(manifestHash))
    bad("missing manifest hash");

  const provenance = doc["provenance"];
  if (
    typeof provenance !== "object" ||
    provenance === null ||
    Array.isArray(provenance)
  )
    bad("missing provenance");

  return doc as unknown as SourceManifestDoc;
}

/** Lexical re-validation of stored paths; never trust a stored manifest blindly. */
function validateManifestPath(
  entryPath: string,
  bad: (why: string) => never,
): void {
  if (entryPath.includes("\0")) bad("path contains NUL");
  if (entryPath.includes("\\")) bad("path contains backslash");
  if (entryPath.startsWith("/")) bad("path is absolute");
  if (/^[A-Za-z]:/.test(entryPath)) bad("path has a drive letter");
  const segments = entryPath.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    bad(`path has unsafe segments: ${entryPath}`);
  }
}

function validateSymlinkTarget(
  target: string,
  entryPath: string,
  bad: (why: string) => never,
): void {
  if (target.includes("\0")) bad(`symlink target contains NUL: ${entryPath}`);
  if (target.startsWith("/")) bad(`symlink target is absolute: ${entryPath}`);
  if (target.includes("\\"))
    bad(`symlink target contains backslash: ${entryPath}`);
  if (/^[A-Za-z]:/.test(target)) {
    bad(`symlink target escapes: ${entryPath}`);
  }
  // Walk the target relative to the link's containing directory; the level
  // must never drop below the package root.
  let level = entryPath.split("/").length - 1;
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      level -= 1;
      if (level < 0)
        bad(`symlink target escapes the package root: ${entryPath}`);
      continue;
    }
    level += 1;
  }
}

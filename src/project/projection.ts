import { constants } from "node:fs";
import {
  open,
  readdir,
  realpath,
  rename,
  rm,
  symlink as fsSymlink,
} from "node:fs/promises";
import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import { acquireLock } from "../util/locks.ts";
import {
  ensureDirWithMode,
  fsyncDir,
  isErrno,
  mkdirp,
  pathExists,
  rmrfNoFollow,
  writeFileAtomic,
} from "../util/fsx.ts";
import { randomId } from "../util/ids.ts";
import { canonicalJson } from "../util/json.ts";
import { packageName } from "../install/lock.ts";

/**
 * Project projection: direct dependency links plus `.bin` and install state
 * (SPEC 10.3, 14.3). The projection is replaced transactionally: a staging
 * tree is built next to `node_modules`, the previous generation is moved
 * aside, the staged tree is renamed into place, and only then is the old
 * generation removed. A crash leaves either the old complete projection or
 * the new complete projection; recovery reads the journal and the filesystem
 * together (SPEC 17.3).
 *
 * Local state lives under `<project>/.zyrk-local/`, is never required to
 * clone and reinstall, and is never copied into a lockfile.
 */

export const PROJECT_STATE_DIR = ".zyrk-local";

export type ProjectionEntry = {
  /** Dependency name as it appears under `node_modules` (alias-aware). */
  name: string;
  /** Absolute package directory inside its shared realization. */
  linkTarget: string;
};

export type ProjectionResult = {
  nodeModulesDir: string;
  generationId: string;
};

type ProjectionEvent = {
  at: string;
  event: "staged" | "old-moved" | "published" | "done";
  generationId: string;
  metadataOnly?: boolean;
  files?: Array<{
    name: "package.json" | "package-lock.json";
    before: string | null;
    after: string;
  }>;
};

function journalPath(projectDir: string): string {
  return path.join(projectDir, PROJECT_STATE_DIR, "journal.jsonl");
}

function lockPath(projectDir: string): string {
  return path.join(projectDir, PROJECT_STATE_DIR, "project.lock");
}

async function appendEvent(
  projectDir: string,
  event: ProjectionEvent,
): Promise<void> {
  const target = journalPath(projectDir);
  await mkdirp(path.dirname(target));
  const handle = await open(
    target,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.write(`${canonicalJson(event)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readEvents(projectDir: string): Promise<ProjectionEvent[]> {
  let text: string;
  let handle;
  try {
    handle = await open(
      journalPath(projectDir),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  const events: ProjectionEvent[] = [];
  const lines = text.split("\n").filter((line) => line !== "");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A torn final append may be ignored; earlier corruption is fatal.
      if (i === lines.length - 1) break;
      throw new ZyrkError(
        "ZYRK_STORE_CORRUPT",
        "Project recovery journal is malformed.",
        { remedy: "Restore the local journal before retrying installation." },
      );
    }
    const event = parsed as Partial<ProjectionEvent>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      !["staged", "old-moved", "published", "done"].includes(
        String(event.event),
      ) ||
      typeof event.generationId !== "string" ||
      !/^gen1_[a-zA-Z0-9_-]+$/.test(event.generationId) ||
      event.files?.some(
        (file) =>
          !["package.json", "package-lock.json"].includes(file.name) ||
          (file.before !== null && typeof file.before !== "string") ||
          typeof file.after !== "string",
      )
    ) {
      throw new ZyrkError(
        "ZYRK_STORE_CORRUPT",
        "Project recovery journal is malformed.",
        { remedy: "Restore the local journal before retrying installation." },
      );
    }
    events.push(event as ProjectionEvent);
  }
  return events;
}

function validateProjectFiles(
  files: ReadonlyArray<{
    name: "package.json" | "package-lock.json";
    contents: string;
  }>,
): void {
  for (const file of files) {
    if (file.name !== "package.json" && file.name !== "package-lock.json") {
      throw new ZyrkError(
        "ZYRK_MANIFEST_INVALID",
        "Unsafe project metadata filename.",
        { remedy: "Only package.json and package-lock.json may be written." },
      );
    }
  }
}

/**
 * Bring the project back to a complete projection after an interrupted
 * install, then clear the journal. Callers must hold the project lock.
 */
export async function recoverProjection(projectDir: string): Promise<void> {
  const events = await readEvents(projectDir);
  const last = events.at(-1);
  const nodeModules = path.join(projectDir, "node_modules");

  let names: string[] = [];
  try {
    names = await readdir(projectDir);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }

  // Staging trees from an interrupted run are never live: the journaled swap
  // is the only path that can publish one.
  for (const name of names) {
    if (name.startsWith("node_modules.zyrk-staging-")) {
      await rmrfNoFollow(path.join(projectDir, name));
    }
  }

  if (last === undefined) return;
  const previous = path.join(
    projectDir,
    `node_modules.zyrk-old-${last.generationId}`,
  );
  if (await pathExists(previous)) {
    if (!(await pathExists(nodeModules))) {
      // The swap had moved the old projection aside but never published a
      // replacement: put the old complete projection back.
      await rename(previous, nodeModules);
    } else {
      await rmrfNoFollow(previous);
    }
  }
  const staged = events.find(
    (event) =>
      event.generationId === last.generationId && event.files !== undefined,
  );
  if (staged?.files) {
    const { readFile } = await import("node:fs/promises");
    let active: unknown;
    try {
      active = JSON.parse(
        await readFile(
          path.join(nodeModules, ".zyrk", "install-state.json"),
          "utf8",
        ),
      );
    } catch {
      active = null;
    }
    const published =
      staged.metadataOnly === true
        ? last.event === "done"
        : (active as { generationId?: unknown } | null)?.generationId ===
          last.generationId;
    for (const file of staged.files) {
      const contents = published ? file.after : file.before;
      if (contents === null)
        await rm(path.join(projectDir, file.name), { force: true });
      else
        await writeFileAtomic(path.join(projectDir, file.name), contents, {
          mode: 0o644,
        });
    }
  }
  await rm(journalPath(projectDir), { force: true });
}

/**
 * Publish a projection for `entries` under the project lock. Replaces a
 * previous projection only after the new one is fully staged.
 */
export async function installProjection(
  projectDir: string,
  entries: ProjectionEntry[],
  options: {
    projectId?: string;
    generationId?: string;
    lockHeld?: boolean;
    bins?: Record<string, string>;
    files?: Array<{
      name: "package.json" | "package-lock.json";
      contents: string;
    }>;
    readiness?: "ready" | "intentionally-unbuilt";
    metadata?: Record<string, unknown>;
  } = {},
): Promise<ProjectionResult> {
  const lock = options.lockHeld
    ? undefined
    : await acquireLock(lockPath(projectDir), { name: "project mutation" });
  try {
    await recoverProjection(projectDir);

    const generationId = options.generationId ?? `gen1_${randomId("", 12)}`;
    if (!/^gen1_[a-zA-Z0-9_-]+$/.test(generationId))
      throw new ZyrkError(
        "ZYRK_MANIFEST_INVALID",
        "Unsafe projection generation identity.",
        {
          remedy: "Use an opaque generation identity without path separators.",
        },
      );
    const staging = path.join(
      projectDir,
      `node_modules.zyrk-staging-${generationId}`,
    );
    const previous = path.join(
      projectDir,
      `node_modules.zyrk-old-${generationId}`,
    );
    const nodeModules = path.join(projectDir, "node_modules");

    await ensureDirWithMode(staging, 0o755);
    let published = false;
    try {
      const seenDeps = new Set<string>();
      const allowedRoots: string[] = [];
      for (const entry of entries) {
        if (!packageName(entry.name))
          throw new ZyrkError(
            "ZYRK_MANIFEST_INVALID",
            "Unsafe projection dependency name.",
            { remedy: "Use a valid registry package name." },
          );
        const folded = entry.name.toLowerCase();
        if (seenDeps.has(folded))
          throw new ZyrkError(
            "ZYRK_MANIFEST_INVALID",
            "Duplicate or case-colliding projection dependency name.",
            { remedy: "Remove conflicting dependency names." },
          );
        seenDeps.add(folded);
        if (
          typeof entry.linkTarget !== "string" ||
          entry.linkTarget === "" ||
          entry.linkTarget.includes("\0") ||
          !path.isAbsolute(entry.linkTarget)
        )
          throw new ZyrkError(
            "ZYRK_MANIFEST_INVALID",
            "Unsafe projection link target.",
            { remedy: "Use a valid absolute package realization path." },
          );
        const target = path.join(staging, ...entry.name.split("/"));
        await mkdirp(path.dirname(target));
        await fsSymlink(entry.linkTarget, target);
        const canonicalRoot = await realpath(entry.linkTarget).catch(
          () => null,
        );
        if (canonicalRoot !== null) allowedRoots.push(canonicalRoot);
      }

      if (Object.keys(options.bins ?? {}).length) {
        await mkdirp(path.join(staging, ".bin"));
        const seenBins = new Set<string>();
        for (const [name, target] of Object.entries(options.bins ?? {})) {
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
            throw new ZyrkError(
              "ZYRK_MANIFEST_INVALID",
              "Unsafe binary name.",
              {
                remedy: "Use a package with safe bin entries.",
              },
            );
          const foldedBin = name.toLowerCase();
          if (seenBins.has(foldedBin))
            throw new ZyrkError(
              "ZYRK_MANIFEST_INVALID",
              "Duplicate or case-colliding binary name.",
              { remedy: "Remove conflicting package bin names." },
            );
          seenBins.add(foldedBin);
          if (
            typeof target !== "string" ||
            target === "" ||
            target.includes("\0") ||
            !path.isAbsolute(target)
          )
            throw new ZyrkError(
              "ZYRK_MANIFEST_INVALID",
              "Unsafe dependency binary path.",
              { remedy: "Use a package with safe bin entries." },
            );
          const realTarget = await realpath(target).catch(() => null);
          if (
            realTarget === null ||
            !allowedRoots.some(
              (rootDir) =>
                realTarget === rootDir ||
                realTarget.startsWith(`${rootDir}${path.sep}`),
            )
          ) {
            throw new ZyrkError(
              "ZYRK_MANIFEST_INVALID",
              "Dependency binary target escapes projected packages.",
              {
                remedy:
                  "Use a package whose bin entries stay inside its directory.",
              },
            );
          }
          const quote = (value: string): string =>
            "'" + value.replaceAll("'", "'\\''") + "'";
          const handle = await open(realTarget, "r");
          const prefix = Buffer.alloc(256);
          let count: number;
          let targetStat;
          try {
            targetStat = await handle.stat();
            if (!targetStat.isFile()) {
              throw new ZyrkError(
                "ZYRK_MANIFEST_INVALID",
                "Dependency binary target is not a regular file.",
                { remedy: "Select a package shipping regular bin files." },
              );
            }
            count = (await handle.read(prefix, 0, prefix.length, 0)).bytesRead;
          } finally {
            await handle.close();
          }
          const firstLine =
            prefix.subarray(0, count).toString("utf8").split("\n")[0] ?? "";
          const node = firstLine.startsWith("#!")
            ? /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:[^\s]*\/)?node(?:\s|$)/.test(
                firstLine,
              )
            : /\.(?:[cm]?js|ts)$/.test(realTarget);
          if (
            (targetStat.mode & 0o111) !== 0 &&
            (!node || firstLine.startsWith("#!"))
          )
            await fsSymlink(target, path.join(staging, ".bin", name));
          else {
            if (!node)
              throw new ZyrkError(
                "ZYRK_MANIFEST_INVALID",
                "Non-executable dependency bin has no Node entry point.",
                { remedy: "Select a package shipping executable bin files." },
              );
            await writeFileAtomic(
              path.join(staging, ".bin", name),
              `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(target)} "$@"\n`,
              { mode: 0o755 },
            );
          }
        }
      }
      await ensureDirWithMode(path.join(staging, ".zyrk"), 0o755);
      const state = {
        linker: "shared",
        ...options.metadata,
        schemaVersion: 1,
        generationId,
        ...(options.projectId === undefined
          ? {}
          : { projectId: options.projectId }),
        createdAt: new Date().toISOString(),
        readiness: options.readiness ?? "ready",
        direct: entries.map((entry) => ({
          name: entry.name,
          target: entry.linkTarget,
        })),
      };
      await writeFileAtomic(
        path.join(staging, ".zyrk", "install-state.json"),
        `${JSON.stringify(state, null, 2)}\n`,
        {
          mode: 0o644,
        },
      );
      validateProjectFiles(options.files ?? []);
      const { readFile } = await import("node:fs/promises");
      const files = [];
      for (const file of options.files ?? []) {
        let before: string | null = null;
        try {
          before = await readFile(path.join(projectDir, file.name), "utf8");
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
        files.push({ name: file.name, before, after: file.contents });
      }
      await appendEvent(projectDir, {
        at: new Date().toISOString(),
        event: "staged",
        generationId,
        files,
      });
      for (const file of files)
        await writeFileAtomic(path.join(projectDir, file.name), file.after, {
          mode: 0o644,
        });

      const hadPrevious = await pathExists(nodeModules);
      if (hadPrevious) {
        await rename(nodeModules, previous);
        await fsyncDir(projectDir);
        await appendEvent(projectDir, {
          at: new Date().toISOString(),
          event: "old-moved",
          generationId,
        });
      }
      await rename(staging, nodeModules);
      published = true;
      await fsyncDir(projectDir);
      await appendEvent(projectDir, {
        at: new Date().toISOString(),
        event: "published",
        generationId,
      });

      if (hadPrevious) await rmrfNoFollow(previous);
      await appendEvent(projectDir, {
        at: new Date().toISOString(),
        event: "done",
        generationId,
      });
      await rm(journalPath(projectDir), { force: true });

      return { nodeModulesDir: nodeModules, generationId };
    } catch (error) {
      if (!published) await rmrfNoFollow(staging).catch(() => {});
      throw error;
    }
  } finally {
    await lock?.release();
  }
}

/** Journal metadata-only changes while the caller holds the project lock. */
export async function installMetadata(
  projectDir: string,
  files: Array<{
    name: "package.json" | "package-lock.json";
    contents: string;
  }>,
): Promise<void> {
  await recoverProjection(projectDir);
  validateProjectFiles(files);
  const { readFile } = await import("node:fs/promises");
  const generationId = `gen1_${randomId("", 12)}`;
  const snapshots = [];
  for (const file of files) {
    let before: string | null = null;
    try {
      before = await readFile(path.join(projectDir, file.name), "utf8");
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    snapshots.push({ name: file.name, before, after: file.contents });
  }
  await appendEvent(projectDir, {
    at: new Date().toISOString(),
    event: "staged",
    generationId,
    metadataOnly: true,
    files: snapshots,
  });
  for (const file of snapshots)
    await writeFileAtomic(path.join(projectDir, file.name), file.after, {
      mode: 0o644,
    });
  await appendEvent(projectDir, {
    at: new Date().toISOString(),
    event: "done",
    generationId,
  });
  await rm(journalPath(projectDir), { force: true });
}

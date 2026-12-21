/** Shared payload copying, scanning, link validation, and option helpers for deploy/docker. */
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import * as path from "node:path";
import { renderCommandOutput } from "../cli/terminal.ts";
import { ZyrkError, type ErrorCode } from "../errors.ts";
import { openStoreDb } from "../store/db.ts";
import { contextIdFor, graphHash, type GraphDoc } from "../store/graph.ts";
import type { Store } from "../store/layout.ts";
import { packageDirIn, selectRealizationDirs } from "../store/realize.ts";
import { isPlainObject, isWithinDir, shellQuote } from "../util/common.ts";
import { validateNativeExport } from "./native-export.ts";

export type Obj = Record<string, unknown>;
export const object = isPlainObject;
export const within = isWithinDir;
export { shellQuote };

export function error(code: ErrorCode, message: string): ZyrkError {
  return new ZyrkError(code, message, {
    remedy:
      "Select explicit runtime files and a direct Node entry, install a ready graph, and use a new output directory.",
  });
}

export type DeployCommandOptions = {
  command: "deploy" | "docker";
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  json?: boolean;
};

export function flags(args: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const item = args[i]!;
    const split = item.indexOf("=");
    const key = split < 0 ? item : item.slice(0, split);
    const value = split < 0 ? args[++i] : item.slice(split + 1);
    if (!key.startsWith("--") || !value || value.startsWith("--"))
      throw error(
        "ZYRK_USAGE",
        "Docker/deploy options require explicit values.",
      );
    result.set(key, [...(result.get(key) ?? []), value]);
  }
  return result;
}

export function one(f: Map<string, string[]>, key: string): string | undefined {
  const values = f.get(key);
  if ((values?.length ?? 0) > 1)
    throw error("ZYRK_USAGE", "An option was supplied more than once.");
  return values?.[0];
}

export function relativeFile(value: string): string {
  if (
    !value ||
    value.includes("\\") ||
    path.isAbsolute(value) ||
    value.split("/").some((p) => !p || p === "." || p === "..") ||
    /[\0\r\n*?\[\]]/.test(value)
  )
    throw error(
      "ZYRK_USAGE",
      "Runtime file selections must be concrete safe project-relative paths.",
    );
  return value;
}

export function sensitive(name: string): boolean {
  return (
    /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git|\.zyrk-local|node_modules|\.ssh)$/i.test(
      name,
    ) || /\.(?:pem|key|p12|pfx)$/i.test(name)
  );
}

export async function readJson(file: string): Promise<Obj> {
  try {
    if (!(await lstat(file)).isFile())
      throw error(
        "ZYRK_MANIFEST_INVALID",
        "Cannot read deployment project metadata.",
      );
    const doc: unknown = JSON.parse(await readFile(file, "utf8"));
    if (object(doc)) return doc;
  } catch (cause) {
    if (cause instanceof ZyrkError) throw cause;
  }
  throw error(
    "ZYRK_MANIFEST_INVALID",
    "Cannot read deployment project metadata.",
  );
}

export function output(
  options: DeployCommandOptions,
  result: Obj,
  human: string,
): void {
  options.stdout.write(
    options.json
      ? JSON.stringify({
          schemaVersion: 1,
          command: options.command,
          ...result,
        }) + "\n"
      : renderCommandOutput(options.command, `${human}\n`, {
          ...(options.stdout.isTTY === undefined
            ? {}
            : { isTTY: options.stdout.isTTY }),
          color:
            options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
        }),
  );
}

export function runtimeFiles(
  f: Map<string, string[]>,
  manifest: Obj,
): string[] {
  const raw = f.get("--files") ?? manifest.files;
  if (
    !Array.isArray(raw) ||
    !raw.length ||
    raw.some((v) => typeof v !== "string")
  )
    throw error(
      "ZYRK_USAGE",
      "Declare runtime files with repeated --files paths or a package.json files array.",
    );
  return [...new Set(raw.map((v) => relativeFile(String(v))))];
}

export function entryFile(f: Map<string, string[]>, manifest: Obj): string {
  let entry = one(f, "--entry");
  if (
    !entry &&
    object(manifest.scripts) &&
    typeof manifest.scripts.start === "string"
  )
    entry = /^node\s+([a-zA-Z0-9_./-]+)$/.exec(manifest.scripts.start)?.[1];
  if (!entry)
    throw error(
      "ZYRK_USAGE",
      "Choose a direct Node runtime entry with --entry <project-relative-file>.",
    );
  return relativeFile(entry);
}

export async function copyApplication(
  source: string,
  target: string,
  project: string,
): Promise<void> {
  if (path.relative(project, source).split(path.sep).some(sensitive))
    throw error(
      "ZYRK_POLICY_DENIED",
      "A runtime file selection includes credentials, control state, or development dependencies.",
    );
  const stat = await lstat(source).catch(() => null);
  if (!stat)
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "A selected runtime file is missing.",
    );
  if (
    stat.isSymbolicLink() ||
    (await realpath(source).catch(() => null)) !== source
  )
    throw error(
      "ZYRK_DEPLOY_ESCAPE",
      "Application runtime selections must contain real files and directories without linked ancestors.",
    );
  if (stat.isDirectory()) {
    await mkdir(target, { recursive: true });
    for (const name of await readdir(source))
      await copyApplication(
        path.join(source, name),
        path.join(target, name),
        project,
      );
  } else if (stat.isFile()) {
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    await chmod(target, stat.mode & 0o111 ? 0o755 : 0o644);
  } else
    throw error(
      "ZYRK_DEPLOY_ESCAPE",
      "Special files cannot be exported as application files.",
    );
}

export async function relativeLink(
  link: string,
  target: string,
): Promise<void> {
  await mkdir(path.dirname(link), { recursive: true });
  const existing = await lstat(link).catch(() => null);
  if (existing) {
    if (
      existing.isSymbolicLink() &&
      (await readlink(link)) === path.relative(path.dirname(link), target)
    )
      return;
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "Conflicting dependency or executable slots exist in the runtime graph.",
    );
  }
  await symlink(path.relative(path.dirname(link), target), link);
}

export async function validateLinks(root: string, dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name),
      stat = await lstat(file);
    if (stat.isSymbolicLink()) {
      const target = await readlink(file);
      const resolved = await realpath(file).catch(() => "");
      if (
        !resolved ||
        path.isAbsolute(target) ||
        !within(root, path.resolve(path.dirname(file), target)) ||
        !within(root, resolved)
      )
        throw error(
          "ZYRK_DEPLOY_ESCAPE",
          "A portable link escapes the deployment boundary.",
        );
    } else if (stat.isDirectory()) await validateLinks(root, file);
  }
}

export async function privateDirectories(
  project: string,
  store: Store,
  graph: GraphDoc,
  state: Obj,
): Promise<Map<string, string>> {
  const profile = state.buildProfile;
  if (
    !object(profile) ||
    typeof state.generationId !== "string" ||
    !/^gen1_[a-z2-7]+$/.test(state.generationId) ||
    typeof state.projectId !== "string"
  )
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "Private generation has no supported build profile or selected identity.",
    );
  if (
    profile.node !== process.version ||
    profile.abi !== process.versions.modules ||
    profile.platform !== process.platform ||
    profile.arch !== process.arch
  )
    throw error(
      "ZYRK_PLATFORM_UNSUPPORTED",
      "Private export requires its exact recorded Node, ABI, platform and architecture.",
    );
  if (
    typeof profile.candidate !== "string" ||
    !/^[0-9a-f]{128}$/.test(profile.candidate) ||
    state.graphDigest !== graphHash(graph) ||
    state.storeRoot !== store.root
  )
    throw error(
      "ZYRK_STORE_CORRUPT",
      "Private generation profile does not match its selected graph and store.",
    );
  const base = path.join(
    project,
    ".zyrk-local",
    "generations",
    state.generationId,
  );
  if (
    state.privateDir !== base ||
    !Array.isArray(state.instances) ||
    state.instances.some((id) => typeof id !== "string")
  )
    throw error(
      "ZYRK_STORE_CORRUPT",
      "Private generation instance selection is invalid.",
    );
  // Packages outside the writable closure stay in the shared store.
  const shared = selectRealizationDirs(store, graph);
  const db = openStoreDb(store.paths.dbFile);
  const directories = new Map<string, string>();
  try {
    const generation = db
      .prepare(
        "SELECT graph_digest,readiness,state FROM generations WHERE generation_id=? AND project_id=?",
      )
      .get(state.generationId, state.projectId) as
      { graph_digest: string; readiness: string; state: string } | undefined;
    if (
      !generation ||
      generation.graph_digest !== graphHash(graph) ||
      generation.readiness !== "ready" ||
      generation.state !== "active"
    )
      throw error(
        "ZYRK_STORE_CORRUPT",
        "Private deployment requires the active ready generation recorded by the project.",
      );
    const rows = db
      .prepare(
        "SELECT gi.context_id,ri.instance_id,ri.path FROM generation_instances gi JOIN realization_instances ri ON gi.instance_id=ri.instance_id WHERE gi.generation_id=? AND ri.verification_state='verified'",
      )
      .all(state.generationId) as Array<{
      context_id: string;
      instance_id: string;
      path: string;
    }>;
    const ids = new Set(state.instances as string[]);
    if (
      rows.length !== ids.size ||
      rows.some((row) => !ids.has(row.instance_id))
    )
      throw error(
        "ZYRK_STORE_CORRUPT",
        "Private generation instance metadata disagrees with the selected projection.",
      );
    const byContext = new Map(rows.map((row) => [row.context_id, row.path]));
    for (const node of graph.nodes) {
      const directory = path.join(base, contextIdFor(graph, node.key));
      const recorded = byContext.get(contextIdFor(graph, node.key));
      const sharedDirectory = shared.get(node.key);
      if (recorded !== undefined && recorded === sharedDirectory) {
        directories.set(node.key, sharedDirectory);
        continue;
      }
      if (recorded !== directory)
        throw error(
          "ZYRK_DEPLOY_ESCAPE",
          "Private context path is outside its exact selected generation.",
        );
      directories.set(node.key, directory);
      const pkg = packageDirIn(directory, node.name);
      const ancestors = [
        path.join(project, ".zyrk-local"),
        path.join(project, ".zyrk-local/generations"),
        base,
        directory,
        path.join(directory, "node_modules"),
        ...(node.name.startsWith("@") ? [path.dirname(pkg)] : []),
        pkg,
      ];
      for (const ancestor of ancestors) {
        const metadata = await lstat(ancestor).catch(() => null);
        if (!metadata?.isDirectory() || metadata.isSymbolicLink())
          throw error(
            "ZYRK_DEPLOY_ESCAPE",
            "Private generation passes through an unexpected link or missing directory.",
          );
      }
    }
  } finally {
    db.close();
  }
  return directories;
}

export async function validatePrivateProjection(
  project: string,
  graph: GraphDoc,
  directories: ReadonlyMap<string, string>,
  selected: ReadonlySet<string>,
  roots: Readonly<Record<string, string>>,
): Promise<void> {
  const nodes = new Map(graph.nodes.map((node) => [node.key, node]));
  const check = async (slot: string, target: string): Promise<void> => {
    const metadata = await lstat(slot).catch(() => null);
    if (
      !metadata?.isSymbolicLink() ||
      (await realpath(slot).catch(() => null)) !== target
    )
      throw error(
        "ZYRK_DEPLOY_ESCAPE",
        "Private dependency projection does not select its recorded context.",
      );
  };
  for (const [name, key] of Object.entries(roots))
    await check(
      path.join(project, "node_modules", name),
      packageDirIn(directories.get(key)!, nodes.get(key)!.name),
    );
  for (const key of selected) {
    const node = nodes.get(key)!;
    const pkg = packageDirIn(directories.get(key)!, node.name);
    const names = new Set([node.name]);
    for (const edge of node.edges) {
      const target = nodes.get(edge.target)!;
      const slot = names.has(edge.name)
        ? path.join(pkg, "node_modules", ...edge.name.split("/"))
        : path.join(
            directories.get(key)!,
            "node_modules",
            ...edge.name.split("/"),
          );
      await check(
        slot,
        packageDirIn(directories.get(target.key)!, target.name),
      );
      names.add(edge.name);
    }
  }
}

export type PrivateBudget = { entries: number; bytes: number; started: number };

function checkPrivateBudget(budget: PrivateBudget): void {
  if (
    budget.entries > 200_000 ||
    budget.bytes > 4 * 1024 * 1024 * 1024 ||
    Date.now() - budget.started > 120_000
  )
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "Private deployment exceeds its file, byte or duration budget.",
    );
}

function nativeMagic(buffer: Buffer): boolean {
  const magic = buffer.subarray(0, 4).toString("hex");
  return (
    [
      "7f454c46",
      "feedface",
      "cefaedfe",
      "feedfacf",
      "cffaedfe",
      "cafebabe",
      "bebafeca",
    ].includes(magic) || buffer.subarray(0, 2).toString("ascii") === "MZ"
  );
}

export async function scanOrCopyPrivateFile(
  source: string,
  target: string | undefined,
  forbidden: readonly string[],
  budget: PrivateBudget,
): Promise<void> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let outputHandle;
  try {
    const metadata = await input.stat();
    if (!metadata.isFile())
      throw error(
        "ZYRK_DEPLOY_ESCAPE",
        "Private payload contains a special filesystem entry.",
      );
    let nativeSnapshot: Buffer | undefined;
    if (/\.node$/i.test(source)) {
      if (metadata.size > 64 * 1024 * 1024)
        throw error(
          "ZYRK_DEPLOY_NONRELOCATABLE",
          "Native addon exceeds the validated export size budget.",
        );
      const bytes = Buffer.alloc(metadata.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = await input.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!read.bytesRead)
          throw error(
            "ZYRK_DEPLOY_NONRELOCATABLE",
            "Native addon changed during export validation.",
          );
        offset += read.bytesRead;
      }
      validateNativeExport(bytes);
      nativeSnapshot = bytes;
    }
    if (target !== undefined)
      outputHandle = await open(
        target,
        "wx",
        metadata.mode & 0o111 ? 0o755 : 0o644,
      );
    const needles = [
      ...new Set(
        forbidden.flatMap((value) => [
          value,
          JSON.stringify(value).slice(1, -1),
        ]),
      ),
    ].map((value) => Buffer.from(value));
    const overlap = Math.max(4096, ...needles.map((value) => value.length));
    let previous = Buffer.alloc(0);
    let first = true;
    let fileBytes = 0;
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      let bytes: Buffer;
      if (nativeSnapshot) {
        bytes = nativeSnapshot.subarray(fileBytes, fileBytes + chunk.length);
      } else {
        const read = await input.read(chunk, 0, chunk.length, null);
        bytes = chunk.subarray(0, read.bytesRead);
      }
      const bytesRead = bytes.length;
      if (!bytesRead) break;
      fileBytes += bytesRead;
      budget.bytes += bytesRead;
      checkPrivateBudget(budget);
      if (fileBytes > 512 * 1024 * 1024)
        throw error(
          "ZYRK_DEPLOY_NONRELOCATABLE",
          "A private generated file exceeds the deployment byte budget.",
        );
      if (first && nativeMagic(bytes) && !/\.node$/i.test(source))
        throw error(
          "ZYRK_DEPLOY_NONRELOCATABLE",
          "Native dependency outputs require a validated export adapter.",
        );
      first = false;
      const inspect = Buffer.concat([previous, bytes]);
      if (needles.some((needle) => inspect.includes(needle)))
        throw error(
          "ZYRK_DEPLOY_NONRELOCATABLE",
          "Private output embeds an absolute host project or store path.",
        );
      if (
        /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\bnpm_[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|https?:\/\/[^\s/@]+:[^\s/@]+@|["']?_(?:authToken|auth|password)["']?\s*[:=]\s*["']?[^\s"';,}]+/i.test(
          inspect.toString("utf8"),
        )
      )
        throw error(
          "ZYRK_DEPLOY_NONRELOCATABLE",
          "Private output contains credential-like content.",
        );
      previous = Buffer.from(
        inspect.subarray(Math.max(0, inspect.length - overlap)),
      );
      if (outputHandle) {
        let offset = 0;
        while (offset < bytes.length) {
          const written = await outputHandle.write(
            bytes,
            offset,
            bytes.length - offset,
          );
          if (!written.bytesWritten)
            throw error(
              "ZYRK_DEPLOY_NONRELOCATABLE",
              "Cannot finish copying private dependency output.",
            );
          offset += written.bytesWritten;
        }
      }
    }
  } finally {
    await input.close();
    await outputHandle?.close();
  }
}

export async function copyPrivatePayload(
  source: string,
  target: string,
  sourceRoot: string,
  targetRoot: string,
  skip: ReadonlySet<string>,
  forbidden: readonly string[],
  budget: PrivateBudget,
): Promise<void> {
  const metadata = await lstat(source);
  budget.entries++;
  checkPrivateBudget(budget);
  const relative = path.relative(sourceRoot, source);
  if (skip.has(relative)) return;
  const name = path.basename(source);
  if (relative && name !== "node_modules" && sensitive(name))
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "Private dependency output contains a credential or host configuration filename.",
    );
  if (metadata.isSymbolicLink()) {
    const actual = await realpath(source).catch(() => null);
    if (actual === null || !within(sourceRoot, actual))
      throw error(
        "ZYRK_DEPLOY_ESCAPE",
        "Private payload link escapes its package or has no stable target.",
      );
    const mapped = path.join(targetRoot, path.relative(sourceRoot, actual));
    await symlink(path.relative(path.dirname(target), mapped) || ".", target);
    return;
  }
  if (metadata.isDirectory()) {
    await mkdir(target, { recursive: true });
    for (const name of (await readdir(source)).sort())
      await copyPrivatePayload(
        path.join(source, name),
        path.join(target, name),
        sourceRoot,
        targetRoot,
        skip,
        forbidden,
        budget,
      );
    return;
  }
  if (!metadata.isFile())
    throw error(
      "ZYRK_DEPLOY_ESCAPE",
      "Private payload contains a special filesystem entry.",
    );
  await mkdir(path.dirname(target), { recursive: true });
  await scanOrCopyPrivateFile(source, target, forbidden, budget);
}

export async function scanPrivateExport(
  root: string,
  forbidden: readonly string[],
  budget: PrivateBudget,
): Promise<void> {
  for (const name of await readdir(root)) {
    const file = path.join(root, name);
    const metadata = await lstat(file);
    budget.entries++;
    checkPrivateBudget(budget);
    if (metadata.isDirectory())
      await scanPrivateExport(file, forbidden, budget);
    else if (metadata.isFile())
      await scanOrCopyPrivateFile(file, undefined, forbidden, budget);
  }
}

/** Self-contained runtime deployment and explicit local Docker commands. */
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { findProjectBoundary, resolveStoreRoot } from "../config/paths.ts";
import { lockedGraph } from "../install/lock.ts";
import { selectPlatformGraph } from "../install/platform.ts";
import { installedRegistryConfig } from "../install/registry-policy.ts";
import { findWorkspaceRoot } from "../install/workspaces.ts";
import {
  configFingerprint,
  manifestFingerprint,
  scriptPolicyFingerprint,
  type ManifestDeclaration,
} from "../lockfile/fingerprints.ts";
import { assertFrozenCompatible, validateLockDoc } from "../lockfile/read.ts";
import { contextIdFor, createGraphDoc } from "../store/graph.ts";
import { Store } from "../store/layout.ts";
import { readSourceManifest } from "../store/manifests.ts";
import { packageDirIn, selectRealizationDirs } from "../store/realize.ts";
import { verifyRealization } from "../store/verify.ts";
import { sha512Hex } from "../util/hash.ts";
import { canonicalJson } from "../util/json.ts";
import { acquireLock } from "../util/locks.ts";
import {
  copyApplication,
  copyPrivatePayload,
  entryFile,
  error,
  flags,
  object,
  one,
  output,
  privateDirectories,
  readJson,
  relativeLink,
  runtimeFiles,
  scanOrCopyPrivateFile,
  scanPrivateExport,
  shellQuote,
  validateLinks,
  validatePrivateProjection,
  within,
  type DeployCommandOptions,
} from "./deploy-payload.ts";
import { exportWorkspace } from "./deploy-workspace.ts";
import { docker } from "./docker.ts";
import { loadProjectPatches } from "./patch.ts";

export type { DeployCommandOptions };

export async function runDeployCommand(
  options: DeployCommandOptions,
): Promise<number> {
  const boundary =
    (await findWorkspaceRoot(options.cwd)) ??
    (await findProjectBoundary(options.cwd));
  if (!boundary)
    throw error("ZYRK_MANIFEST_INVALID", "Cannot find a project to deploy.");
  const project = await realpath(boundary);
  const manifest = await readJson(path.join(project, "package.json"));
  if (options.command === "docker") return docker(options, project, manifest);
  const f = flags(options.args);
  for (const key of f.keys())
    if (!["--out", "--omit", "--files", "--entry"].includes(key))
      throw error("ZYRK_USAGE", "Unknown deploy option.");
  if (one(f, "--omit") !== undefined && one(f, "--omit") !== "dev")
    throw error("ZYRK_USAGE", "Deploy supports only --omit=dev.");
  const destination = one(f, "--out");
  if (!destination)
    throw error("ZYRK_USAGE", "Deploy requires --out <new-directory>.");
  const out = path.resolve(options.cwd, destination);
  if (
    out === project ||
    within(out, project) ||
    within(path.join(project, "node_modules"), out) ||
    within(path.join(project, ".zyrk-local"), out)
  )
    throw error(
      "ZYRK_DEPLOY_ESCAPE",
      "Deployment output overlaps the project input.",
    );
  const parent = await realpath(path.dirname(out)).catch(() => {
    throw error("ZYRK_USAGE", "Deployment output parent must already exist.");
  });
  const actualOut = path.join(parent, path.basename(out));
  if (
    actualOut !== out ||
    actualOut === project ||
    within(actualOut, project) ||
    within(path.join(project, "node_modules"), actualOut) ||
    within(path.join(project, ".zyrk-local"), actualOut)
  )
    throw error(
      "ZYRK_DEPLOY_ESCAPE",
      "Deployment output resolves through a link or overlaps project input.",
    );
  if (await lstat(out).catch(() => null))
    throw error(
      "ZYRK_USAGE",
      "Deployment output already exists; choose a new directory.",
    );
  const files = runtimeFiles(f, manifest);
  const entry = entryFile(f, manifest);
  if (!files.some((file) => within(file, entry)))
    throw error(
      "ZYRK_DEPLOY_NONRELOCATABLE",
      "The Node entry is absent from the selected runtime files.",
    );
  for (const file of files)
    if (
      within(path.join(project, file), out) ||
      within(out, path.join(project, file))
    )
      throw error(
        "ZYRK_DEPLOY_ESCAPE",
        "Deployment output overlaps selected runtime files.",
      );
  const control = await lstat(path.join(project, ".zyrk-local")).catch(
    () => null,
  );
  if (control && (!control.isDirectory() || control.isSymbolicLink()))
    throw error("ZYRK_STORE_CORRUPT", "Project control directory is unsafe.");
  const projectLock = await acquireLock(
    path.join(project, ".zyrk-local/project.lock"),
    { name: "portable deployment" },
  );
  try {
    const state = await readJson(
      path.join(project, "node_modules/.zyrk/install-state.json"),
    );
    const rawLock = await readJson(path.join(project, "package-lock.json"));
    if (
      manifest.workspaces !== undefined ||
      (object(rawLock.zyrk) && rawLock.zyrk.version === 2)
    )
      return await exportWorkspace(
        options,
        project,
        manifest,
        state,
        out,
        parent,
        files,
        entry,
      );
    const doc = validateLockDoc(rawLock, "project package-lock.json");
    const resolved = lockedGraph(doc);
    const privateGraph = state.linker === "private";
    if (state.readiness !== "ready")
      throw error(
        "ZYRK_SCRIPT_BLOCKED",
        "Cannot export an unready or intentionally unbuilt generation.",
      );
    if (
      state.lockDigest !== sha512Hex(canonicalJson(doc)) ||
      doc.zyrk?.manifest !==
        manifestFingerprint(manifest as ManifestDeclaration)
    )
      throw error(
        "ZYRK_LOCK_MISMATCH",
        "Deployment manifest, lock, and installed generation disagree.",
      );
    if (resolved.nodes.length) {
      const registryConfig = installedRegistryConfig(state, resolved.nodes);
      const patches = await loadProjectPatches(project);
      const policy = object(manifest.zyrk) ? manifest.zyrk : {};
      assertFrozenCompatible(doc, {
        manifest: manifestFingerprint(manifest as ManifestDeclaration),
        scripts: scriptPolicyFingerprint(policy.scripts),
        config: configFingerprint({
          ...registryConfig,
          linker: "shared",
          ...(Array.isArray(policy.mutablePackages)
            ? { mutablePackages: policy.mutablePackages as string[] }
            : {}),
          ...(patches.length
            ? {
                patches: sha512Hex(
                  canonicalJson(
                    patches.map((p) => ({
                      sourceId: p.sourceId,
                      digest: p.digest,
                    })),
                  ),
                ),
              }
            : {}),
        }),
      });
    }
    if (state.platform !== process.platform || state.arch !== process.arch)
      throw error(
        "ZYRK_PLATFORM_UNSUPPORTED",
        "Deployment requires artifacts for the current platform and architecture.",
      );
    const store = await Store.open({
      root: resolveStoreRoot({ env: options.env }).root,
    });
    store.requireInitialized();
    if (within(store.root, out))
      throw error(
        "ZYRK_DEPLOY_ESCAPE",
        "Deployment output must be outside the managed store.",
      );
    const barrier = await acquireLock(
      path.join(store.paths.locksDir, "liveness.lock"),
      { name: "portable deployment retention" },
    );
    try {
      const installedKeys = new Set(
        Array.isArray(state.contexts)
          ? state.contexts.filter((v): v is string => typeof v === "string")
          : [],
      );
      const activeResolved = selectPlatformGraph(
        {
          ...resolved,
          roots: resolved.roots.filter((root) =>
            installedKeys.has(root.target),
          ),
        },
        new Set(
          Object.keys(
            object(manifest.optionalDependencies)
              ? manifest.optionalDependencies
              : {},
          ),
        ),
      );
      const installedNodes = activeResolved.nodes.filter((n) =>
        installedKeys.has(n.key),
      );
      const graph = createGraphDoc(
        installedNodes.map((n) => ({ ...n, deps: n.edges })),
      );
      const directories = privateGraph
        ? await privateDirectories(project, store, graph, state)
        : selectRealizationDirs(store, graph);
      const selectedRoots: Record<string, string> = {};
      const declarations = {
        ...(object(manifest.dependencies) ? manifest.dependencies : {}),
        ...(object(manifest.optionalDependencies)
          ? manifest.optionalDependencies
          : {}),
      };
      for (const name of Object.keys(declarations)) {
        const key = doc.zyrk?.roots["."]?.[name];
        if (key && installedKeys.has(key)) selectedRoots[name] = key;
        else if (
          !object(manifest.optionalDependencies) ||
          manifest.optionalDependencies[name] === undefined
        )
          throw error(
            "ZYRK_OFFLINE_MISSING",
            "A required runtime dependency is not installed.",
          );
      }
      const selected = new Set<string>();
      const byKey = new Map(graph.nodes.map((n) => [n.key, n]));
      const visit = (key: string) => {
        if (selected.has(key)) return;
        selected.add(key);
        const node = byKey.get(key);
        if (!node)
          throw error(
            "ZYRK_OFFLINE_MISSING",
            "A runtime dependency edge is missing.",
          );
        for (const edge of node.edges) visit(edge.target);
      };
      Object.values(selectedRoots).forEach(visit);
      if (privateGraph)
        await validatePrivateProjection(
          project,
          graph,
          directories,
          selected,
          selectedRoots,
        );
      else
        for (const key of selected)
          await verifyRealization({
            store,
            graph,
            rootKey: key,
            contextId: contextIdFor(graph, key),
            realizationDirs: directories,
          });
      const stage = await mkdtemp(path.join(parent, ".zyrk-deploy-"));
      try {
        for (const file of files)
          await copyApplication(
            path.join(project, file),
            path.join(stage, file),
            project,
          );
        const deployedManifest = { ...manifest };
        delete deployedManifest.devDependencies;
        delete deployedManifest.zyrk;
        delete deployedManifest.packageManager;
        await writeFile(
          path.join(stage, "package.json"),
          JSON.stringify(deployedManifest, null, 2) + "\n",
        );
        const packageDirs = new Map<string, string>();
        const privateBudget = { entries: 0, bytes: 0, started: Date.now() };
        for (const key of selected) {
          const node = byKey.get(key)!;
          const context = contextIdFor(graph, key);
          const sourceDir = packageDirIn(directories.get(key)!, node.name);
          const targetDir = packageDirIn(
            path.join(stage, "node_modules/.zyrk/portable", context),
            node.name,
          );
          packageDirs.set(key, targetDir);
          await mkdir(targetDir, { recursive: true });
          if (privateGraph) {
            const nestedSlots = new Set<string>();
            const names = new Set([node.name]);
            for (const edge of node.edges) {
              if (names.has(edge.name))
                nestedSlots.add(
                  path.join("node_modules", ...edge.name.split("/")),
                );
              names.add(edge.name);
            }
            await copyPrivatePayload(
              sourceDir,
              targetDir,
              sourceDir,
              targetDir,
              nestedSlots,
              [project, store.root],
              privateBudget,
            );
            continue;
          }
          const source = await readSourceManifest(store, node.sourceId);
          for (const e of source.manifest.entries) {
            const target = path.join(targetDir, e.path);
            if (!within(targetDir, target))
              throw error(
                "ZYRK_DEPLOY_ESCAPE",
                "A dependency source path escapes its portable package.",
              );
            await mkdir(path.dirname(target), { recursive: true });
            if (e.type === "dir") await mkdir(target, { recursive: true });
            else if (e.type === "symlink") {
              if (
                path.isAbsolute(e.target) ||
                !within(targetDir, path.resolve(path.dirname(target), e.target))
              )
                throw error(
                  "ZYRK_DEPLOY_ESCAPE",
                  "A package symlink escapes its portable package.",
                );
              await symlink(e.target, target);
            } else {
              await scanOrCopyPrivateFile(
                path.join(sourceDir, e.path),
                target,
                [project, store.root],
                privateBudget,
              );
              await chmod(target, e.mode === "exec" ? 0o755 : 0o644);
            }
          }
        }
        for (const key of selected) {
          const node = byKey.get(key)!,
            pkg = packageDirs.get(key)!;
          for (const edge of node.edges) {
            const modules =
              edge.name === node.name
                ? path.join(pkg, "node_modules")
                : path.dirname(
                    node.name.startsWith("@") ? path.dirname(pkg) : pkg,
                  );
            await relativeLink(
              path.join(modules, edge.name),
              packageDirs.get(edge.target)!,
            );
          }
        }
        for (const [name, key] of Object.entries(selectedRoots))
          await relativeLink(
            path.join(stage, "node_modules", name),
            packageDirs.get(key)!,
          );
        for (const [name, key] of Object.entries(selectedRoots)) {
          const node = doc.zyrk!.nodes[key]!;
          for (const [bin, target] of Object.entries(node.bin ?? {})) {
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bin))
              throw error(
                "ZYRK_DEPLOY_ESCAPE",
                "Unsafe executable name in portable graph.",
              );
            const file = path.resolve(packageDirs.get(key)!, target);
            if (!within(packageDirs.get(key)!, file))
              throw error(
                "ZYRK_DEPLOY_ESCAPE",
                "Portable executable escapes its package.",
              );
            const stat = await lstat(file).catch(() => null);
            if (!stat?.isFile())
              throw error(
                "ZYRK_DEPLOY_NONRELOCATABLE",
                "A required package executable is missing.",
              );
            if ((stat.mode & 0o111) !== 0)
              await relativeLink(
                path.join(stage, "node_modules/.bin", bin),
                file,
              );
            else {
              await mkdir(path.join(stage, "node_modules/.bin"), {
                recursive: true,
              });
              const rel = path
                .relative(path.join(stage, "node_modules/.bin"), file)
                .split(path.sep)
                .join("/");
              await writeFile(
                path.join(stage, "node_modules/.bin", bin),
                '#!/bin/sh\nexec node "$(dirname "$0")"/' +
                  shellQuote(rel) +
                  ' "$@"\n',
                { mode: 0o755 },
              );
            }
          }
          void name;
        }
        const entryStat = await lstat(path.join(stage, entry)).catch(
          () => null,
        );
        if (!entryStat?.isFile())
          throw error(
            "ZYRK_DEPLOY_NONRELOCATABLE",
            "The selected runtime Node entry is missing.",
          );
        await scanPrivateExport(stage, [project, store.root], privateBudget);
        await validateLinks(stage, stage);
        await writeFile(
          path.join(stage, "zyrk-deploy.json"),
          JSON.stringify(
            {
              schemaVersion: 1,
              platform: process.platform,
              arch: process.arch,
              node: process.version,
              entry: ["node", entry],
              requirements: ["Node.js " + process.versions.node.split(".")[0]],
              packages: selected.size,
              files,
              validation: "structural; application smoke test not run",
            },
            null,
            2,
          ) + "\n",
        );
        await rename(stage, out);
        output(
          options,
          {
            packages: selected.size,
            entry: ["node", entry],
            validation: "structural",
          },
          `Exported ${selected.size} runtime dependencies. Start with: node ${entry}. Structural validation passed; no application smoke test ran.`,
        );
        return 0;
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    } finally {
      await barrier.release();
    }
  } finally {
    await projectLock.release();
  }
}

import { sourceProgress, reportLinked } from "./progress.ts";
import { computeDependencyPlan, type DependencyPlan } from "./plan.ts";
import {
  platformOmissionSummary,
  unmetPeerSummary,
  selectPlatformGraph,
} from "./platform.ts";
import type { RuntimePlatform } from "../resolve/resolver.ts";
import { findWorkspaceRoot } from "./workspaces.ts";
import { assertSupportedSourcePayload } from "./source-policy.ts";
import { prepareRepair } from "./repair.ts";
import { createFetchOperation } from "../fetch/package.ts";
import {
  candidates,
  candidateDigest,
  approveCandidate,
  assertApproved,
  reviewBuildCandidates,
  dependencyClosure,
  materializePrivate,
  pruneSupersededGenerations,
  buildPrivate,
  type BuildCandidate,
} from "./private.ts";
import { loadProjectPatches, applyProjectPatches } from "../commands/patch.ts";
import { registerGeneration } from "./metadata.ts";
import { randomId } from "../util/ids.ts";
import { createRootOverrides } from "../resolve/overrides.ts";
import { importNpmLock } from "./import-npm.ts";
/** Native project install: resolve -> verify -> realize -> journaled publication. */
import { readFile, realpath, lstat, mkdir, rm } from "node:fs/promises";
import * as path from "node:path";
import npa from "npm-package-arg";
import { satisfies } from "semver";
import { ZyrkError } from "../errors.ts";
import { RegistryClient } from "../fetch/registry.ts";
import { installBudgets } from "./budgets.ts";
import type { ResolverLimits } from "../resolve/resolver.ts";
import type { ExtractionLimits } from "../extract/tarball.ts";
import { extractTarball } from "../extract/tarball.ts";
import { commitExtractedSource } from "../store/source.ts";
import { Store } from "../store/layout.ts";
import { Transaction } from "../store/txn.ts";
import {
  readSourceManifest,
  readSourceManifestsBatch,
  sourceManifestPath,
  type SourceManifestDoc,
} from "../store/manifests.ts";
import { realizeGraph, selectRealizationDirs } from "../store/realize.ts";
import { createGraphDoc, graphHash } from "../store/graph.ts";
import {
  resolveRequirements,
  type FinalizedGraph,
  type UnmetPeer,
} from "../resolve/resolver.ts";
import { filterUnmetPeers, parsePeerDependencyRules } from "./peer-rules.ts";
import {
  gateReleaseAge,
  type ReleaseTimesProvider,
} from "../resolve/release-age.ts";
import { parseRequirement } from "../resolve/spec.ts";
import { loadReleaseAgePolicy, RELEASE_AGE_KEYS } from "./release-policy.ts";
import { readLockfile, assertFrozenCompatible } from "../lockfile/read.ts";
import { writeLockfile } from "../lockfile/write.ts";
import {
  configFingerprint,
  manifestFingerprint,
  scriptPolicyFingerprint,
  type ManifestDeclaration,
} from "../lockfile/fingerprints.ts";
import {
  installProjection,
  installMetadata,
  recoverProjection,
  PROJECT_STATE_DIR,
  type ProjectionEntry,
} from "../project/projection.ts";
import { acquireLock } from "../util/locks.ts";
import {
  isErrno,
  pathExists,
  rmrfNoFollow,
  writeFileAtomic,
} from "../util/fsx.ts";
import { sha512Hex } from "../util/hash.ts";
import { canonicalJson } from "../util/json.ts";
import { lockedGraph, packageName, cleanUrl, lockMismatch } from "./lock.ts";

export type InstallProgress = {
  phase:
    | "planning"
    | "resolving"
    | "fetching"
    | "realizing"
    | "building"
    | "linking"
    | "complete";
  completed?: number;
  total?: number;
  reused?: number;
  downloaded?: number;
  stage?: string;
  index?: number;
  durationMs?: number;
  package?: {
    name: string;
    version: string;
    status:
      "downloading" | "downloaded" | "reused" | "linked" | "building" | "built";
    bytes?: number;
  };
};
export type InstallOptions = {
  onProgress?: (event: InstallProgress) => void;
  projectDir: string;
  /** Target selection only; Store.open still checks the actual host. */
  platform?: RuntimePlatform;
  store: Store;
  registry: RegistryClient;
  specs?: readonly string[];
  saveDev?: boolean;
  saveOptional?: boolean;
  importNpm?: boolean;
  mutation?: {
    remove?: readonly string[];
    update?: readonly string[];
    latest?: boolean;
    /** Reselect every importer from scratch instead of keeping locked picks. */
    dedupe?: boolean;
  };
  saveExact?: boolean;
  frozen?: boolean;
  offline?: boolean;
  ignoreScripts?: boolean;
  lockfileOnly?: boolean;
  fetchOnly?: boolean;
  omitDev?: boolean;
  plan?: boolean;
  env?: NodeJS.ProcessEnv;
  reviewBuilds?: boolean;
  approveBuilds?: readonly string[];
  requestBuildApproval?: (
    builds: readonly BuildCandidate[],
  ) => Promise<readonly string[]>;
  rebuild?: boolean;
  repair?: boolean;
  resolveBudget?: Partial<ResolverLimits>;
  extractBudget?: Partial<ExtractionLimits>;
  fetchBudget?: {
    maxArchiveBytes?: number;
    maxExpandedBytes?: number;
    deadlineMs?: number;
  };
};
export type InstallResult = {
  readiness:
    | "ready"
    | "intentionally-unbuilt"
    | "lockfile-only"
    | "fetched"
    | "build-review"
    | "plan";
  packages: number;
  reused: number;
  warnings: string[];
  unmetPeers?: UnmetPeer[];
  generationId?: string;
  candidateDigest?: string;
  builds?: BuildCandidate[];
  buildReviews?: import("./private.ts").BuildReview[];
  plan?: DependencyPlan;
};
type Manifest = ManifestDeclaration & {
  name?: string;
  version?: string;
  scripts?: Record<string, string>;
  zyrk?: unknown;
  [key: string]: unknown;
};
function error(
  code:
    | "ZYRK_MANIFEST_INVALID"
    | "ZYRK_NOT_IMPLEMENTED"
    | "ZYRK_POLICY_DENIED"
    | "ZYRK_USAGE"
    | "ZYRK_OFFLINE_MISSING",
  message: string,
): ZyrkError {
  const remedy = {
    ZYRK_MANIFEST_INVALID:
      "Correct the package.json syntax or dependency declarations, then run zyrk install again.",
    ZYRK_NOT_IMPLEMENTED:
      "Remove the unsupported project setting or use a supported workflow; run zyrk --help to review available commands.",
    ZYRK_POLICY_DENIED:
      "Review the project and user policy settings involved in this operation, then retry with an explicitly supported configuration.",
    ZYRK_USAGE:
      "Run zyrk install --help to review supported install options and correct the invocation.",
    ZYRK_OFFLINE_MISSING:
      "Connect to the configured registry and run zyrk install to verify and cache the required sources; retry offline after that succeeds.",
  }[code];
  return new ZyrkError(code, message, {
    remedy,
  });
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function readManifest(
  project: string,
): Promise<{ doc: Manifest; text: string }> {
  let doc: unknown, text: string;
  try {
    text = await readFile(path.join(project, "package.json"), "utf8");
    doc = JSON.parse(text);
  } catch {
    throw error(
      "ZYRK_MANIFEST_INVALID",
      "Cannot read the project's package.json as JSON.",
    );
  }
  if (!object(doc))
    throw error(
      "ZYRK_MANIFEST_INVALID",
      "Project package.json must be an object.",
    );
  for (const group of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    const entries = doc[group];
    if (entries === undefined) continue;
    if (
      !object(entries) ||
      Object.entries(entries).some(
        ([name, spec]) => !packageName(name) || typeof spec !== "string",
      )
    )
      throw error(
        "ZYRK_MANIFEST_INVALID",
        `Project ${group} must contain valid package names and string specifiers.`,
      );
  }
  if (
    doc.workspaces !== undefined ||
    doc.bundledDependencies !== undefined ||
    doc.bundleDependencies !== undefined
  )
    throw error(
      "ZYRK_NOT_IMPLEMENTED",
      "Project workspaces and bundled dependencies are not supported by install yet.",
    );
  if (
    doc.zyrk !== undefined &&
    (!object(doc.zyrk) ||
      Object.keys(doc.zyrk).some(
        (key) =>
          ![
            "scripts",
            "audit",
            "patches",
            "mutablePackages",
            "peerDependencyRules",
            ...RELEASE_AGE_KEYS,
          ].includes(key),
      ) ||
      (doc.zyrk.scripts !== undefined &&
        (!object(doc.zyrk.scripts) ||
          Object.keys(doc.zyrk.scripts).some(
            (k) => !["default", "allow", "deny"].includes(k),
          ) ||
          (doc.zyrk.scripts.default !== undefined &&
            doc.zyrk.scripts.default !== "deny") ||
          [doc.zyrk.scripts.allow, doc.zyrk.scripts.deny].some(
            (v) =>
              v !== undefined &&
              (!Array.isArray(v) || v.some((x) => typeof x !== "string")),
          ))))
  )
    throw error(
      "ZYRK_POLICY_DENIED",
      "Project zyrk policy contains unsupported settings; use documented script, patch, audit, release-age, or mutable-package configuration.",
    );
  return { doc: doc as Manifest, text };
}
function requirements(manifest: Manifest): Record<string, string> {
  return {
    ...manifest.devDependencies,
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  };
}
function scriptPolicy(manifest: Manifest): unknown {
  return object(manifest.zyrk) ? manifest.zyrk.scripts : undefined;
}

export async function installProject(
  options: InstallOptions,
): Promise<InstallResult> {
  options.onProgress?.({ phase: "planning" });
  const budgets = installBudgets(options.env ?? process.env);
  options = {
    ...options,
    resolveBudget: { ...budgets.resolveBudget, ...options.resolveBudget },
    extractBudget: { ...budgets.extractBudget, ...options.extractBudget },
    fetchBudget: { ...budgets.fetchBudget, ...options.fetchBudget },
  };
  if (await findWorkspaceRoot(options.projectDir)) {
    const { installWorkspaceProject } = await import("./workspace-install.ts");
    return installWorkspaceProject(options);
  }
  const project = await realpath(options.projectDir);
  const preliminaryManifest = (await readManifest(project)).doc;
  const preliminaryOverrides = createRootOverrides(preliminaryManifest);
  const releaseAge = await loadReleaseAgePolicy({
    env: options.env ?? process.env,
    projectDir: project,
  });
  if (options.importNpm) {
    const preliminaryLock = (
      await readLockfile(path.join(project, "package-lock.json"))
    )?.doc;
    if (preliminaryLock && !preliminaryLock.zyrk)
      importNpmLock(
        preliminaryLock,
        requirements(preliminaryManifest),
        (name) => options.registry.originFor(name),
        preliminaryOverrides,
      );
  }
  // A local control-directory link would redirect locks and recovery writes.
  const local = path.join(project, PROJECT_STATE_DIR);
  try {
    const stat = await lstat(local);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw error(
        "ZYRK_POLICY_DENIED",
        "Project control directory must be a real directory.",
      );
  } catch (cause) {
    if (!isErrno(cause, "ENOENT")) throw cause;
    await mkdir(local, { mode: 0o700, recursive: true });
    const created = await lstat(local);
    if (!created.isDirectory() || created.isSymbolicLink())
      throw error(
        "ZYRK_POLICY_DENIED",
        "Project control directory must be a real directory.",
      );
  }
  const held = await acquireLock(path.join(local, "project.lock"), {
    name: "project install",
  });
  const operation = createFetchOperation(options.fetchBudget);
  let txn: Transaction | undefined;
  let barrier: Awaited<ReturnType<typeof acquireLock>> | undefined;
  let registration: Awaited<ReturnType<typeof registerGeneration>> | undefined;
  let privateGraph = false;
  let activated = false;
  let generationDir: string | undefined;
  try {
    await recoverProjection(project);
    const { doc: manifest, text: originalManifest } =
      await readManifest(project);
    const originalManifestDoc = JSON.parse(originalManifest) as Manifest;
    const patches = await loadProjectPatches(project);
    const patchDigest = patches.length
      ? sha512Hex(
          canonicalJson(
            patches.map((p) => ({ sourceId: p.sourceId, digest: p.digest })),
          ),
        )
      : undefined;
    const specs = options.specs ?? [];
    const mutation = options.mutation;
    if (mutation?.remove) {
      for (const name of mutation.remove) {
        if (!packageName(name))
          throw error(
            "ZYRK_USAGE",
            "Remove needs valid direct dependency names.",
          );
        let found = false;
        for (const group of [
          "dependencies",
          "devDependencies",
          "optionalDependencies",
          "peerDependencies",
        ] as const) {
          if (manifest[group]?.[name] !== undefined) {
            delete manifest[group]![name];
            found = true;
          }
        }
        if (!found)
          throw error(
            "ZYRK_USAGE",
            "Cannot remove a package that is not a direct dependency.",
          );
      }
    }
    const updating = mutation?.update !== undefined;
    const updateNames = new Set(
      mutation?.update?.length
        ? mutation.update
        : Object.keys(requirements(manifest)),
    );
    if (updating)
      for (const name of updateNames)
        if (requirements(manifest)[name] === undefined)
          throw error(
            "ZYRK_USAGE",
            "Cannot update a package that is not a direct dependency.",
          );
    if (
      (options.frozen || options.offline) &&
      (specs.length > 0 || mutation !== undefined)
    )
      throw error(
        "ZYRK_USAGE",
        "Adding package specifications cannot be combined with frozen or offline installation.",
      );
    for (const spec of specs) {
      let parsed: ReturnType<typeof npa>;
      try {
        parsed = npa(spec);
      } catch {
        throw error(
          "ZYRK_USAGE",
          "Cannot parse the requested package specification.",
        );
      }
      if (
        !parsed.name ||
        !packageName(parsed.name) ||
        !["version", "range", "tag", "alias"].includes(parsed.type)
      )
        throw error(
          "ZYRK_USAGE",
          "Install accepts registry packages and npm aliases only.",
        );
      const group = options.saveOptional
        ? "optionalDependencies"
        : options.saveDev
          ? "devDependencies"
          : "dependencies";
      const requested =
        parsed.rawSpec === "" || parsed.rawSpec === "*"
          ? "latest"
          : parsed.rawSpec;
      manifest[group] = { ...manifest[group], [parsed.name]: requested };
      for (const other of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
      ] as const)
        if (other !== group && manifest[other])
          delete manifest[other]![parsed.name];
    }
    const overrides = createRootOverrides(manifest);
    const peerRules = parsePeerDependencyRules(
      object(manifest.zyrk) ? manifest.zyrk.peerDependencyRules : undefined,
    );
    const allDeps = requirements(manifest);
    for (const [name, spec] of Object.entries(allDeps))
      parseRequirement(name, spec);
    const fingerprints = () => ({
      manifest: manifestFingerprint(manifest),
      scripts: scriptPolicyFingerprint(scriptPolicy(manifest)),
      config: configFingerprint({
        registry: options.registry.origin,
        registries: options.registry.scopedRegistries,
        linker: "shared",
        ...(object(manifest.zyrk) &&
        Array.isArray(manifest.zyrk.mutablePackages)
          ? { mutablePackages: manifest.zyrk.mutablePackages as string[] }
          : {}),
        ...(patchDigest === undefined ? {} : { patches: patchDigest }),
      }),
    });
    const lockPath = path.join(project, "package-lock.json");
    const existing = (
      await readLockfile(lockPath, !options.frozen && !options.offline)
    )?.doc;
    const priorNodes: { name: string; version: string }[] = [];
    if (existing?.zyrk) {
      try {
        const priorGraph = lockedGraph(existing);
        for (const n of priorGraph.nodes) {
          priorNodes.push({ name: n.name, version: n.version });
        }
      } catch {
        // Ignore unparseable prior lock
      }
    } else if (existing?.packages) {
      for (const [key, pkg] of Object.entries(existing.packages)) {
        if (
          key.startsWith("node_modules/") &&
          !key.slice(13).includes("node_modules/")
        ) {
          const name = key.slice(13);
          if (
            pkg &&
            typeof pkg === "object" &&
            "version" in pkg &&
            typeof pkg.version === "string"
          ) {
            priorNodes.push({ name, version: pkg.version });
          }
        }
      }
    }
    let resolved: FinalizedGraph | undefined;
    let heldBack: string | undefined;
    if (options.importNpm && (!existing || existing.zyrk))
      throw lockMismatch(
        "import --from npm requires an existing npm-only lockfile",
      );
    if (existing && !existing.zyrk) {
      if (options.frozen || options.offline || specs.length)
        throw lockMismatch(
          "npm-only lockfile requires a non-frozen adoption install before adding packages",
        );
      resolved = importNpmLock(
        existing,
        allDeps,
        (name) => options.registry.originFor(name),
        overrides,
      );
    }
    if (
      existing?.zyrk &&
      specs.length === 0 &&
      !updating &&
      !mutation?.remove?.length
    ) {
      let compatible = true;
      try {
        assertFrozenCompatible(existing, fingerprints());
        if (existing.zyrk?.platformPolicy !== "portable-optional/1")
          throw lockMismatch(
            "lock predates portable platform selections; refresh intentionally",
          );
      } catch (cause) {
        if (options.frozen) throw cause;
        compatible = false;
      }
      if (compatible) resolved = lockedGraph(existing);
    }
    if (!resolved) {
      if (options.frozen) throw lockMismatch("missing compatible lockfile");
      if (options.offline)
        throw error(
          "ZYRK_OFFLINE_MISSING",
          "Offline installation requires an existing compatible zyrk lockfile.",
        );
      const prior =
        existing?.zyrk?.platformPolicy === "portable-optional/1"
          ? lockedGraph(existing)
          : undefined;
      const fresh = new Set(specs.map((spec) => npa(spec).name));
      options.onProgress?.({ phase: "resolving" });
      const { signal } = operation.operation;
      const metadata: ReleaseTimesProvider = {
        origin: options.registry.origin,
        originFor: (name) => options.registry.originFor(name),
        packument: (name) => options.registry.packument(name, { signal }),
        versionManifest: (name, version) =>
          options.registry.versionManifest(name, version, { signal }),
        publishTimes: (name) => options.registry.publishTimes(name, { signal }),
      };
      const gate =
        releaseAge && gateReleaseAge(metadata, releaseAge, priorNodes);
      resolved = await resolveRequirements({
        overrides,
        ...(peerRules !== undefined ? { peerDependencyRules: peerRules } : {}),
        limits: options.resolveBudget!,
        preservePlatformVariants: true,
        provider: gate ?? metadata,
        requirements: Object.entries(allDeps)
          .map(([name, spec]) => {
            if (updating && updateNames.has(name)) {
              if (mutation?.latest) {
                const parsed = parseRequirement(name, spec);
                return {
                  name,
                  spec:
                    parsed.kind === "alias"
                      ? `npm:${parsed.realName}@latest`
                      : "latest",
                };
              }
              return {
                name,
                spec,
                ...(manifest.optionalDependencies?.[name] === undefined
                  ? {}
                  : { optional: true }),
              };
            }
            const previous = prior?.nodes.find((node) =>
              prior.roots.some(
                (root) => root.name === name && root.target === node.key,
              ),
            );
            const parsed = parseRequirement(name, spec);
            if (
              !fresh.has(name) &&
              previous &&
              previous.name === parsed.realName &&
              parsed.targetKind !== "tag" &&
              satisfies(previous.version, parsed.targetSpec)
            )
              return {
                name,
                spec:
                  parsed.kind === "alias"
                    ? `npm:${previous.name}@${previous.version}`
                    : previous.version,
              };
            return {
              name,
              spec,
              ...(manifest.optionalDependencies?.[name] === undefined
                ? {}
                : { optional: true }),
            };
          })
          .map((requirement) => ({
            ...requirement,
            ...(manifest.optionalDependencies?.[requirement.name] === undefined
              ? {}
              : { optional: true }),
          })),
      });
      heldBack = gate?.heldBack(
        resolved.nodes,
        resolved.roots.map(({ name, target }) => ({
          name,
          target,
          spec:
            mutation?.latest && updateNames.has(name)
              ? "latest"
              : (allDeps[name] ?? ""),
        })),
      );
      if (updating && mutation?.latest)
        for (const name of updateNames) {
          const selected = resolved.nodes.find((node) =>
            resolved!.roots.some(
              (root) => root.name === name && root.target === node.key,
            ),
          );
          if (!selected) throw lockMismatch("updated root disappeared");
          for (const group of [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
          ] as const)
            if (manifest[group]?.[name] !== undefined) {
              const original = parseRequirement(name, manifest[group]![name]!);
              const range = options.saveExact
                ? selected.version
                : `^${selected.version}`;
              manifest[group]![name] =
                original.kind === "alias"
                  ? `npm:${selected.name}@${range}`
                  : range;
            }
        }
    }
    // Save selected tags/bare requests as ranges; never persist an unbound latest.
    for (const spec of specs) {
      const parsed = npa(spec);
      const selected = resolved.nodes.find((n) =>
        resolved!.roots.some(
          (r) => r.name === parsed.name && r.target === n.key,
        ),
      );
      if (!selected || !parsed.name)
        throw error(
          "ZYRK_MANIFEST_INVALID",
          "Resolution lost an explicitly requested package.",
        );
      const group = options.saveOptional
        ? "optionalDependencies"
        : options.saveDev
          ? "devDependencies"
          : "dependencies";
      const declared = manifest[group]?.[parsed.name];
      if (declared !== undefined) {
        const range = options.saveExact
          ? selected.version
          : `^${selected.version}`;
        if (parsed.type === "alias") {
          const inner = parseRequirement(parsed.name, declared);
          if (inner.targetKind === "tag" || inner.targetSpec === "*")
            manifest[group]![parsed.name] = `npm:${selected.name}@${range}`;
        } else if (
          parsed.type === "tag" ||
          parsed.type === "version" ||
          parsed.rawSpec === "*"
        ) {
          manifest[group]![parsed.name] = range;
        }
      }
    }
    // Validate fresh and locked graphs identically, including URL credentials.
    for (const node of resolved.nodes) {
      if (
        !packageName(node.name) ||
        !cleanUrl(node.origin) ||
        !cleanUrl(node.tarballUrl) ||
        node.origin !== options.registry.originFor(node.name)
      )
        throw error(
          "ZYRK_POLICY_DENIED",
          "Selected source has an unsupported or credential-bearing registry origin or archive URL.",
        );
    }
    const activeResolution = selectPlatformGraph(
      {
        ...resolved,
        roots: resolved.roots.filter(
          (r) =>
            !options.omitDev ||
            manifest.dependencies?.[r.name] !== undefined ||
            manifest.optionalDependencies?.[r.name] !== undefined,
        ),
      },
      new Set(Object.keys(manifest.optionalDependencies ?? {})),
      options.platform,
    );
    const selectedRoots = activeResolution.roots;
    const activeNodes = activeResolution.nodes;
    const byKey = new Map(activeNodes.map((n) => [n.key, n]));
    const warnings: string[] = [];
    const omissionSummary = platformOmissionSummary(
      activeResolution.omissions ?? [],
    );
    if (omissionSummary) warnings.push(omissionSummary);
    const { active: activeUnmetPeers } = filterUnmetPeers(
      resolved.unmetPeers ?? [],
      peerRules,
    );
    const peerSummary = unmetPeerSummary(activeUnmetPeers);
    if (peerSummary) warnings.push(peerSummary);
    const unmetField =
      activeUnmetPeers.length > 0 ? { unmetPeers: activeUnmetPeers } : {};
    if (heldBack) warnings.push(heldBack);
    for (const stage of ["preinstall", "install", "postinstall"])
      if (manifest.scripts?.[stage])
        warnings.push(
          `Root ${stage} hook was not run; invoke it explicitly after installation.`,
        );
    if (options.plan) {
      // A plan is a pure preview: resolution ran, but no manifest, lock,
      // store, or projection write may happen past this point.
      return {
        readiness: "plan",
        packages: resolved.nodes.length,
        reused: 0,
        warnings,
        ...unmetField,
        plan: computeDependencyPlan({
          manifests: [{ original: originalManifestDoc, proposed: manifest }],
          priorNodes,
          resolvedNodes: resolved.nodes,
        }),
      };
    }
    barrier = await acquireLock(
      path.join(options.store.paths.locksDir, "liveness.lock"),
      { name: "store liveness" },
    );
    txn = await Transaction.begin(options.store, "install");
    const candidateLock = path.join(txn.dir, "package-lock.json");
    const doc =
      options.frozen && existing
        ? existing
        : await writeLockfile({
            path: candidateLock,
            name: typeof manifest.name === "string" ? manifest.name : "",
            version:
              typeof manifest.version === "string" ? manifest.version : "0.0.0",
            manifestDeps: {
              ...manifest.dependencies,
            },
            manifestOptionalDeps: manifest.optionalDependencies ?? {},
            manifestPeerDeps: manifest.peerDependencies ?? {},
            manifestPeerMeta: object(manifest.peerDependenciesMeta)
              ? (manifest.peerDependenciesMeta as Record<
                  string,
                  { optional?: boolean }
                >)
              : {},
            manifestDevDeps: manifest.devDependencies ?? {},
            resolution: resolved,
            fingerprints: fingerprints(),
            existing: existing ?? null,
          });
    const files: Array<{
      name: "package.json" | "package-lock.json";
      contents: string;
    }> = [];
    if (!options.frozen)
      files.push({
        name: "package-lock.json",
        contents: await readFile(candidateLock, "utf8"),
      });
    if (
      specs.length ||
      mutation?.remove?.length ||
      (updating && mutation?.latest)
    )
      files.push({
        name: "package.json",
        contents: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    if (options.lockfileOnly) {
      // Metadata-only publication uses the same recoverable journal but preserves node_modules.
      await installMetadata(project, files);
      return {
        readiness: "lockfile-only",
        packages: resolved.nodes.length,
        reused: 0,
        warnings,
        ...unmetField,
      };
    }
    await txn.setState("fetching");
    const repairOf = options.repair
      ? selectRealizationDirs(
          options.store,
          createGraphDoc(
            activeNodes.map((node) => ({ ...node, deps: node.edges })),
          ),
        )
      : undefined;
    const repair = options.repair
      ? await prepareRepair({
          store: options.store,
          graphNodes: activeNodes,
          offline: options.offline === true,
        })
      : undefined;
    const unique = new Map(activeNodes.map((n) => [n.sourceId, n]));
    const uniqueNodes = [...unique.values()];
    const progress = sourceProgress(options.onProgress, unique.size);
    options.onProgress?.({
      phase: "fetching",
      completed: 0,
      total: unique.size,
    });
    const manifestCache = new Map<string, SourceManifestDoc>();
    const runPool = async <T>(
      items: readonly T[],
      limit: number,
      fn: (item: T) => Promise<void>,
    ): Promise<void> => {
      if (items.length === 0) return;
      const concurrency = Math.min(items.length, limit);
      let next = 0;
      let failed = false;
      let firstError: unknown;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (failed) return;
          const idx = next;
          if (idx >= items.length) return;
          next += 1;
          try {
            await fn(items[idx]!);
          } catch (err) {
            if (!failed) {
              failed = true;
              firstError = err;
            }
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (failed) throw firstError;
    };
    const cachedNodes: typeof uniqueNodes = [];
    const missingNodes: typeof uniqueNodes = [];
    await runPool(uniqueNodes, 16, async (node) => {
      operation.operation.checkpoint();
      if (await pathExists(sourceManifestPath(options.store, node.sourceId))) {
        cachedNodes.push(node);
      } else {
        missingNodes.push(node);
      }
    });
    if (options.offline && missingNodes.length > 0) {
      const node = missingNodes[0]!;
      throw error(
        "ZYRK_OFFLINE_MISSING",
        `Verified source for ${node.name}@${node.version} is missing from the store.`,
      );
    }
    if (cachedNodes.length > 0) {
      const cachedById = new Map(cachedNodes.map((n) => [n.sourceId, n]));
      await readSourceManifestsBatch(
        options.store,
        cachedNodes.map((n) => n.sourceId),
        (sourceId, doc) => {
          operation.operation.checkpoint();
          manifestCache.set(sourceId, doc);
          progress.verified(cachedById.get(sourceId)!, "reused");
        },
      );
    }
    await runPool(missingNodes, 8, async (node) => {
      operation.operation.checkpoint();
      const tarball = path.join(txn!.dir, `${node.sourceId}.tgz`);
      const downloadProgress = progress.downloading(node);
      const download = await options.registry
        .forPackage(node.name)
        .downloadTarball({
          signal: operation.operation.signal,
          onBytes(bytes) {
            operation.operation.consumeArchiveBytes(bytes);
            downloadProgress(bytes);
          },
          url: node.tarballUrl,
          expectedIntegrity: node.integrity,
          destPath: tarball,
          label: `${node.name}@${node.version}`,
        });
      const extracted = await extractTarball({
        limits: options.extractBudget!,
        signal: operation.operation.signal,
        onExpandedBytes: operation.operation.consumeExpandedBytes,
        tarballPath: tarball,
        destDir: path.join(txn!.dir, node.sourceId),
      });
      const source = await commitExtractedSource({
        store: options.store,
        extraction: extracted,
        name: node.name,
        version: node.version,
        origin: node.origin,
        integrity: download.verifiedSri,
        archiveBytes: download.bytes,
      });
      if (source.sourceId !== node.sourceId)
        throw lockMismatch(
          "download identity disagrees with the locked source",
        );
      await rm(tarball, { force: true });
      const doc = await readSourceManifest(options.store, node.sourceId);
      manifestCache.set(node.sourceId, doc);
      progress.verified(node, "downloaded");
    });
    for (const node of uniqueNodes)
      assertSupportedSourcePayload(node, manifestCache.get(node.sourceId)!);
    await txn.setState("sources-committed");
    if (options.fetchOnly)
      return {
        readiness: "fetched",
        packages: activeNodes.length,
        reused: 0,
        warnings,
        ...unmetField,
      };
    const graph = createGraphDoc(
      activeNodes.map((n) => ({ ...n, deps: n.edges })),
    );
    options.onProgress?.({ phase: "realizing" });
    const sharedRealized = await realizeGraph({
      store: options.store,
      graph,
      manifestCache,
      onProgress: (p) =>
        options.onProgress?.({
          phase: "realizing",
          completed: p.completed,
          total: p.total,
          reused: p.reused,
        }),
      ...(repair ? { instanceSuffix: repair.instanceSuffix } : {}),
    });
    let realized = sharedRealized;
    const generationId = `gen1_${randomId("", 12)}`;
    generationDir = path.join(
      project,
      ".zyrk-local",
      "generations",
      generationId,
    );
    // Packages that must be writable; only they and their ancestors leave
    // the shared store.
    const writable = new Set<string>();
    const privatize = async (keys: Iterable<string>): Promise<void> => {
      const before = writable.size;
      for (const key of keys) writable.add(key);
      if (privateGraph && writable.size === before) return;
      realized = await materializePrivate({
        project,
        store: options.store,
        graph,
        generationId,
        writable,
        shared: sharedRealized,
        ...(privateGraph ? { extend: realized } : {}),
        onProgress: (p) =>
          options.onProgress?.({
            phase: "building",
            completed: p.completed,
            total: p.total,
          }),
      });
      privateGraph = true;
    };
    if (patches.length) {
      const patched = new Set(patches.map((patch) => patch.sourceId));
      await privatize(
        activeNodes.filter((n) => patched.has(n.sourceId)).map((n) => n.key),
      );
      const applied = await applyProjectPatches({
        project,
        store: options.store,
        packages: new Map(
          activeNodes.map((n) => [
            n.key,
            {
              sourceId: n.sourceId,
              directory: realized.packageDirByKey.get(n.key)!,
            },
          ]),
        ),
      });
      if (applied.digest !== patchDigest)
        throw new ZyrkError(
          "ZYRK_LOCK_MISMATCH",
          "Patch artifacts changed during installation.",
          {
            remedy:
              "Review the changed patch artifacts and retry; no dependency scripts were executed.",
          },
        );
    }
    const builds = await candidates(activeNodes, realized.packageDirByKey);
    const reviewedDigest = candidateDigest(
      graph,
      builds,
      scriptPolicy(manifest),
      patchDigest ?? "",
    );
    if (options.reviewBuilds) {
      await writeFileAtomic(
        path.join(project, ".zyrk-local", "build-candidate.json"),
        JSON.stringify({ schemaVersion: 1, candidate: reviewedDigest, builds }),
        { mode: 0o600 },
      );
      if (options.approveBuilds)
        await approveCandidate({
          project,
          digest: reviewedDigest,
          builds,
          selected: options.approveBuilds,
          env: options.env ?? process.env,
          policy: scriptPolicy(manifest),
          portable: true,
          lockHeld: true,
        });
      const buildReviews = await reviewBuildCandidates({
        project,
        env: options.env ?? process.env,
        digest: reviewedDigest,
        builds,
        policy: scriptPolicy(manifest),
      });
      if (privateGraph) await rmrfNoFollow(generationDir).catch(() => {});
      return {
        readiness: "build-review",
        packages: activeNodes.length,
        reused: sharedRealized.reused.length,
        warnings,
        ...unmetField,
        candidateDigest: reviewedDigest,
        builds,
        buildReviews,
      };
    }
    let approvedBuilds: BuildCandidate[] = [];
    if (builds.length && !options.ignoreScripts) {
      const approvalOptions = {
        project,
        env: options.env ?? process.env,
        digest: reviewedDigest,
        builds,
        policy: scriptPolicy(manifest),
      };
      if (options.rebuild) {
        await assertApproved(approvalOptions);
      }
      let reviews = await reviewBuildCandidates(approvalOptions);
      approvedBuilds = reviews.filter(
        (review) => review.decision === "approved",
      );
      if (
        approvedBuilds.length < builds.length &&
        options.requestBuildApproval
      ) {
        const pending = reviews.filter(
          (review) => review.decision === "pending",
        );
        const selected = pending.length
          ? await options.requestBuildApproval(pending)
          : [];
        if (selected.length) {
          await approveCandidate({
            project,
            digest: reviewedDigest,
            builds: pending,
            selected,
            env: options.env ?? process.env,
            policy: scriptPolicy(manifest),
            portable: true,
            lockHeld: true,
          });
          reviews = await reviewBuildCandidates(approvalOptions);
          approvedBuilds = reviews.filter(
            (review) => review.decision === "approved",
          );
        }
      }
    }
    const unbuilt =
      builds.length > 0 &&
      (options.ignoreScripts === true || approvedBuilds.length < builds.length);
    if (approvedBuilds.length && !options.ignoreScripts) {
      options.onProgress?.({ phase: "building" });
      await privatize(
        dependencyClosure(
          graph,
          approvedBuilds.map((build) => build.key),
        ),
      );
      options.onProgress?.({ phase: "building" });
      await buildPrivate({
        project,
        generationId,
        nodes: activeNodes,
        builds: approvedBuilds,
        realized,
        env: options.env ?? process.env,
        onProgress: (p) =>
          options.onProgress?.({
            phase: "building",
            package: {
              name: p.package.name,
              version: p.package.version,
              status: p.status,
            },
            ...(p.stage !== undefined ? { stage: p.stage } : {}),
            ...(p.index !== undefined ? { index: p.index } : {}),
            ...(p.total !== undefined ? { total: p.total } : {}),
            ...(p.durationMs !== undefined ? { durationMs: p.durationMs } : {}),
          }),
      });
    }
    const mutable = object(manifest.zyrk)
      ? manifest.zyrk.mutablePackages
      : undefined;
    if (mutable !== undefined) {
      if (!Array.isArray(mutable) || mutable.some((v) => typeof v !== "string"))
        throw error(
          "ZYRK_POLICY_DENIED",
          "mutablePackages must be an array of selected package names or source identities.",
        );
      for (const rule of mutable)
        if (!activeNodes.some((n) => n.name === rule || n.sourceId === rule))
          throw error(
            "ZYRK_POLICY_DENIED",
            "A mutable package selector does not match the selected graph.",
          );
      if (mutable.length)
        await privatize(
          activeNodes
            .filter(
              (n) => mutable.includes(n.name) || mutable.includes(n.sourceId),
            )
            .map((n) => n.key),
        );
    }
    if (unbuilt) {
      const skipped = builds.length - approvedBuilds.length;
      warnings.push(
        `${skipped} dependency build ${skipped === 1 ? "script was" : "scripts were"} skipped because approval was not granted; readiness is intentionally unbuilt. Run zyrk approve-builds to review and approve sources.`,
      );
    }
    if (privateGraph) {
      const copied = activeNodes.filter((n) =>
        realized.packageDirByKey
          .get(n.key)!
          .startsWith(path.join(project, ".zyrk-local") + path.sep),
      ).length;
      warnings.push(
        copied === activeNodes.length
          ? `Using private copies of all ${copied} packages for builds, patches, or mutable packages; builds run in their copies.`
          : `Using private copies of ${copied} of ${activeNodes.length} packages for builds, patches, or mutable packages; builds run in their copies and the rest link to the shared store.`,
      );
    }
    const entries: ProjectionEntry[] = selectedRoots.map((r) => ({
      name: r.name,
      linkTarget: realized.packageDirByKey.get(r.target)!,
    }));
    const bins: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    for (const r of selectedRoots) {
      const node = byKey.get(r.target)!;
      const dir = await realpath(realized.packageDirByKey.get(r.target)!);
      for (const [name, target] of Object.entries(node.bin)) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
          throw error(
            "ZYRK_MANIFEST_INVALID",
            "A dependency declares an unsafe executable name.",
          );
        const script = path.resolve(dir, target);
        const actual = await realpath(script).catch(() => "");
        if (
          !actual ||
          (actual !== dir && !actual.startsWith(`${dir}${path.sep}`)) ||
          !(await lstat(actual)).isFile()
        )
          throw error(
            "ZYRK_MANIFEST_INVALID",
            "A dependency executable is missing or escapes its package.",
          );
        if (bins[name] && bins[name] !== script)
          throw error(
            "ZYRK_MANIFEST_INVALID",
            `Direct dependencies declare conflicting executable ${name}.`,
          );
        // Never chmod a shared inode. A shell shim executes non-executable JS with Node.
        bins[name] = script;
      }
    }
    // The durable root exists before links publish; interrupted installs may retain an extra root.
    const projectId = `project1_${sha512Hex(project).slice(0, 32)}`;
    const digest = graphHash(graph);
    await writeFileAtomic(
      path.join(options.store.paths.graphsDir, `${digest}.json`),
      JSON.stringify(graph),
      { mode: 0o600 },
    );
    await writeFileAtomic(
      path.join(options.store.paths.pinsDir, `${projectId}-${digest}.json`),
      JSON.stringify({
        kind: "generation",
        projectId,
        project,
        graph: digest,
        instances: [...sharedRealized.realizationDirByKey.values()],
        sources: [...unique.keys()],
      }),
      { mode: 0o600 },
    );
    if (
      (await readFile(path.join(project, "package.json"), "utf8")) !==
      originalManifest
    )
      throw lockMismatch("package.json changed while installation was running");
    await txn.setState("committing");
    const readiness = unbuilt
      ? ("intentionally-unbuilt" as const)
      : ("ready" as const);
    registration = await registerGeneration({
      store: options.store,
      project,
      projectId,
      generationId,
      graph,
      realized,
      sharedRealized,
      ...(repairOf === undefined ? {} : { repairOf }),
      roots: selectedRoots.map((r) => r.target),
      readiness,
    });
    options.onProgress?.({ phase: "linking" });
    const published = await installProjection(project, entries, {
      generationId,
      lockHeld: true,
      projectId,
      bins,
      files,
      readiness,
      metadata: {
        linker: privateGraph ? "private" : "shared",
        privateDir: privateGraph
          ? path.join(project, ".zyrk-local", "generations", generationId)
          : null,
        buildProfile: privateGraph
          ? {
              node: process.version,
              abi: process.versions.modules,
              platform: process.platform,
              arch: process.arch,
              candidate: reviewedDigest,
              patches: patchDigest ?? null,
            }
          : null,
        storeRoot: options.store.paths.root,
        instances: registration.instances,
        activeContexts: registration.contexts,
        lockDigest: sha512Hex(canonicalJson(doc)),
        registryConfig: {
          registry: options.registry.origin,
          registries: options.registry.scopedRegistries,
        },
        graphDigest: digest,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        contexts: [...realized.realizationDirByKey.keys()],
      },
    });
    registration.activate();
    activated = true;
    await txn.setState("committed");
    // Still under the liveness barrier: no session can lease a superseded
    // generation now, because leases require the active one.
    try {
      const pruned = await pruneSupersededGenerations({
        project,
        projectId,
        store: options.store,
        keep: generationId,
      });
      if (pruned.retained > 0)
        warnings.push(
          `${pruned.retained} superseded private ${pruned.retained === 1 ? "generation is" : "generations are"} kept while a running zyrk session uses ${pruned.retained === 1 ? "it" : "them"}; the next install removes ${pruned.retained === 1 ? "it" : "them"}.`,
        );
    } catch {
      warnings.push(
        "Superseded private generations could not be removed; the next install retries.",
      );
    }
    // Report only the project's direct dependencies as linked; transitive
    // packages stay internal so summaries read like pnpm's.
    reportLinked(
      options.onProgress,
      selectedRoots
        .map((root) => byKey.get(root.target))
        .filter((node): node is NonNullable<typeof node> => node !== undefined),
    );
    return {
      readiness,
      packages: activeNodes.length,
      reused: sharedRealized.reused.length,
      warnings,
      ...unmetField,
      generationId: published.generationId,
    };
  } catch (cause) {
    if (privateGraph && !activated && generationDir)
      await rmrfNoFollow(generationDir).catch(() => {});
    await recoverProjection(project).catch(() => {});
    throw cause;
  } finally {
    operation.close();
    registration?.close();
    try {
      if (txn) await txn.finish();
    } finally {
      await barrier?.release();
      await held.release();
    }
  }
}

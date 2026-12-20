import { normalizeEngineConstraints } from "../util/engines.ts";
/** Adopt npm v2/v3 exact selections without asking the registry to pick versions. */
import {
  createRootOverrides,
  type OverridePolicy,
  type OverrideContext,
} from "../resolve/overrides.ts";
import { validateLockDoc } from "../lockfile/read.ts";
import { canonicalStrongSri } from "../util/integrity.ts";
import { valid, satisfies } from "semver";
import type { NpmLockDoc } from "../lockfile/types.ts";
import type {
  FinalizedGraph,
  ResolvedOccurrence,
  UnmetPeer,
} from "../resolve/resolver.ts";
import { parseRequirement } from "../resolve/spec.ts";
import { sourceIdOf, sha512Hex } from "../util/hash.ts";
import { cleanUrl, lockMismatch, packageName } from "./lock.ts";

export function importNpmLock(
  doc: NpmLockDoc,
  requirements: Record<string, string>,
  origin: string | ((name: string) => string),
  overrides: OverridePolicy = createRootOverrides({}),
): FinalizedGraph {
  validateLockDoc(doc, "package-lock.json");
  const packages = doc.packages;
  if (!packages || !packages[""])
    throw lockMismatch("npm lockfile lacks an importer manifest");
  const locations = new Map<string, ResolvedOccurrence>();
  const find = (from: string, name: string): string | undefined => {
    let current = from;
    for (;;) {
      if (!current.endsWith("node_modules")) {
        const candidate = `${current ? `${current}/` : ""}node_modules/${name}`;
        if (packages[candidate]) return candidate;
      }
      if (!current) return undefined;
      current = current.includes("/")
        ? current.slice(0, current.lastIndexOf("/"))
        : "";
    }
  };
  const unmetPeers: UnmetPeer[] = [];
  const load = (
    location: string,
    edgeName: string,
    spec: string,
    parentContext: OverrideContext,
    /** Requester label when this edge is a peer requirement. */
    peerOf?: string,
  ): ResolvedOccurrence => {
    const selected = overrides.select(parentContext, edgeName, spec);
    spec = selected.spec;
    const contextKey = `${location}\0${selected.context.id}`;
    const existing = locations.get(contextKey);
    const entry = packages[location];
    if (!entry || entry.link === true || entry.inBundle === true)
      throw lockMismatch(
        "npm lock contains an unsupported linked or bundled selection",
      );
    const request = parseRequirement(edgeName, spec);
    const selectedOrigin =
      typeof origin === "string" ? origin : origin(request.realName);
    const name = typeof entry.name === "string" ? entry.name : request.realName;
    const integrity =
      typeof entry.integrity === "string"
        ? canonicalStrongSri(entry.integrity)
        : undefined;
    if (
      !packageName(name) ||
      name !== request.realName ||
      typeof entry.version !== "string" ||
      valid(entry.version) === null ||
      typeof entry.resolved !== "string" ||
      !cleanUrl(entry.resolved) ||
      integrity === undefined
    )
      throw lockMismatch(
        "npm selection lacks a valid name, version, archive, or strong integrity",
      );
    if (
      request.targetKind !== "tag" &&
      !satisfies(entry.version, request.targetSpec)
    ) {
      // npm writes unmet peers below the project's direct dependencies
      // ("overriding peer dependency") and installs the selection anyway.
      // Keep npm's exact selection and report it; every other edge must match.
      if (peerOf === undefined)
        throw lockMismatch(
          "npm selection disagrees with a manifest requirement",
        );
      unmetPeers.push({
        peer: edgeName,
        range: spec,
        found: entry.version,
        requiredBy: peerOf,
      });
    }
    // Every incoming edge must satisfy its requirement, including a cycle or
    // a location already selected by a different dependency.
    if (existing) return existing;
    const node: ResolvedOccurrence = {
      key: `${name}@${entry.version}#${sha512Hex(selected.context.id ? contextKey : location).slice(0, 16)}`,
      name,
      version: entry.version,
      origin: selectedOrigin,
      integrity,
      sourceId: sourceIdOf({
        sourceType: "registry",
        name,
        version: entry.version,
        origin: selectedOrigin,
        integrity,
      }),
      tarballUrl: entry.resolved,
      bin: Object.create(null) as Record<string, string>,
      platform: {},
      edges: [],
      peerBindings: [],
    };
    if (entry.engines !== undefined)
      node.engines = normalizeEngineConstraints(entry.engines, () => {
        throw lockMismatch("invalid npm engine constraint");
      });
    if (
      typeof entry.bin === "object" &&
      entry.bin !== null &&
      !Array.isArray(entry.bin)
    ) {
      for (const [key, value] of Object.entries(entry.bin)) {
        if (typeof value !== "string")
          throw lockMismatch("invalid npm binary entry");
        node.bin[key] = value;
      }
    }
    for (const field of ["os", "cpu", "libc"] as const) {
      const value = entry[field];
      if (value !== undefined) {
        if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
          throw lockMismatch("invalid npm platform constraint");
        node.platform[field] = value as string[];
      }
    }
    locations.set(contextKey, node);
    const dependencies: Record<
      string,
      { spec: string; kind: "prod" | "optional" | "peer" }
    > = Object.create(null) as Record<
      string,
      { spec: string; kind: "prod" | "optional" | "peer" }
    >;
    for (const [group, kind] of [
      ["dependencies", "prod"],
      ["optionalDependencies", "optional"],
      ["peerDependencies", "peer"],
    ] as const) {
      const entries = entry[group];
      if (entries === undefined) continue;
      if (
        typeof entries !== "object" ||
        entries === null ||
        Array.isArray(entries)
      )
        throw lockMismatch("invalid npm dependency declarations");
      for (const [dep, range] of Object.entries(entries)) {
        if (!packageName(dep) || typeof range !== "string")
          throw lockMismatch("invalid npm dependency requirement");
        dependencies[dep] = { spec: range, kind };
      }
    }
    for (const [dep, requirement] of Object.entries(dependencies)) {
      const targetLocation = find(location, dep);
      const meta = entry.peerDependenciesMeta as
        Record<string, { optional?: boolean }> | undefined;
      const optionalPeer =
        requirement.kind === "peer" && meta?.[dep]?.optional === true;
      if (!targetLocation) {
        if (optionalPeer) {
          node.peerBindings.push({ name: dep, target: null, optional: true });
          continue;
        }
        if (requirement.kind === "optional")
          throw lockMismatch(
            "npm lock lacks an exact optional selection; restore a complete npm lock or intentionally resolve fresh without the pruned lock",
          );
        throw lockMismatch("npm lock is missing a required dependency");
      }
      const target = load(
        targetLocation,
        dep,
        requirement.spec,
        selected.context,
        requirement.kind === "peer" ? `${name}@${entry.version}` : undefined,
      );
      node.edges.push({
        name: dep,
        target: target.key,
        kind: requirement.kind,
        spec: requirement.spec,
      });
      if (requirement.kind === "peer")
        node.peerBindings.push({
          name: dep,
          target: target.key,
          ...(optionalPeer ? { optional: true } : {}),
        });
    }
    return node;
  };
  const roots = Object.entries(requirements).map(([name, spec]) => {
    const location = find("", name);
    if (!location) throw lockMismatch("npm lock is missing a direct selection");
    return { name, target: load(location, name, spec, overrides.root).key };
  });
  return {
    nodes: [...locations.values()].sort((a, b) => a.key.localeCompare(b.key)),
    roots,
    ...(unmetPeers.length ? { unmetPeers } : {}),
  };
}

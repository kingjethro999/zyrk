import { ZyrkError } from "../errors.ts";
import { sha512Hex } from "../util/hash.ts";
import { canonicalJson } from "../util/json.ts";
import { CONTEXT_CANONICALIZATION_VERSION } from "../version.ts";

/**
 * Resolved dependency graphs and deterministic context identity (SPEC 9.4).
 *
 * A graph node is one resolved occurrence: exact name, version, and verified
 * source identity. A context id binds the complete reachable subgraph of a
 * node — dependency edges and their transitive closures — but never
 * timestamps, download order, project paths, or input ordering. Nodes are
 * numbered by a canonical rooted traversal over sorted edge labels, so
 * permuted inputs serialize identically. Cycles stay finite references.
 */

export type GraphEdge = {
  /** The dependency name as it appears in `node_modules` (alias-aware). */
  name: string;
  /** Node key of the resolved target occurrence. */
  target: string;
};

export type GraphNode = {
  /**
   * `${name}@${version}`, or `${name}@${version}#${fingerprint}` when the
   * occurrence carries peer bindings: one verified source may back several
   * dependency contexts (SPEC 9.3), and each needs a distinct node.
   */
  key: string;
  name: string;
  version: string;
  sourceId: string;
  /** Canonically sorted by (name, target). */
  edges: GraphEdge[];
};

export type GraphDoc = {
  schemaVersion: 1;
  canonicalizationVersion: number;
  /** Canonically sorted by key. */
  nodes: GraphNode[];
};

export type GraphNodeInput = {
  /** Defaults to `nodeKeyOf(name, version)`; peer-split occurrences pass theirs. */
  key?: string;
  name: string;
  version: string;
  sourceId: string;
  deps?: Array<{ name: string; target: string }>;
};

export function nodeKeyOf(name: string, version: string): string {
  return `${name}@${version}`;
}

/** Build a canonical graph document from arbitrarily ordered inputs. */
export function createGraphDoc(inputs: GraphNodeInput[]): GraphDoc {
  const nodes: GraphNode[] = inputs
    .map((input) => ({
      key: input.key ?? nodeKeyOf(input.name, input.version),
      name: input.name,
      version: input.version,
      sourceId: input.sourceId,
      edges: [...(input.deps ?? [])].sort(compareEdges),
    }))
    .sort((a, b) => compareStrings(a.key, b.key));
  const doc: GraphDoc = {
    schemaVersion: 1,
    canonicalizationVersion: CONTEXT_CANONICALIZATION_VERSION,
    nodes,
  };
  validateGraph(doc);
  return doc;
}

const PEER_KEY_SUFFIX = /^#[0-9a-f]{8,}$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

function isValidPkgName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length <= 214 &&
    PACKAGE_NAME_RE.test(name) &&
    name !== "node_modules" &&
    name !== "__proto__" &&
    name !== "constructor" &&
    name !== "prototype"
  );
}

export function validateGraph(doc: GraphDoc): void {
  if (doc.schemaVersion !== 1) fail("unsupported graph schema version");
  if (
    !Number.isInteger(doc.canonicalizationVersion) ||
    doc.canonicalizationVersion < 1
  )
    fail("invalid graph canonicalization version");
  const keys = new Set<string>();
  for (const node of doc.nodes) {
    if (!isValidPkgName(node.name)) fail(`invalid node package name`);
    if (
      typeof node.sourceId !== "string" ||
      /[\0/\\]/.test(node.sourceId) ||
      node.sourceId.includes("..")
    ) {
      fail(`invalid source id on ${node.key}`);
    }
    const base = nodeKeyOf(node.name, node.version);
    const suffixed =
      node.key.startsWith(`${base}#`) &&
      PEER_KEY_SUFFIX.test(node.key.slice(base.length));
    if (node.key !== base && !suffixed) {
      fail(`node key ${node.key} does not match ${node.name}@${node.version}`);
    }
    if (keys.has(node.key)) fail(`duplicate node key ${node.key}`);
    keys.add(node.key);
  }
  for (const node of doc.nodes) {
    const names = new Set<string>();
    for (const edge of node.edges) {
      if (!isValidPkgName(edge.name)) fail(`invalid edge name on ${node.key}`);
      if (names.has(edge.name))
        fail(`duplicate dependency name ${edge.name} on ${node.key}`);
      names.add(edge.name);
      if (!keys.has(edge.target))
        fail(
          `edge ${edge.name} of ${node.key} targets missing node ${edge.target}`,
        );
    }
  }
}

/** Hash over the whole graph, independent of node ordering. */
export function graphHash(doc: GraphDoc): string {
  const serialized = [...doc.nodes]
    .sort((a, b) => compareStrings(a.key, b.key))
    .map((node) => [
      node.key,
      node.name,
      node.version,
      node.sourceId,
      [...node.edges]
        .sort(compareEdges)
        .map((edge) => [edge.name, edge.target]),
    ]);
  return sha512Hex(
    canonicalJson({ v: doc.canonicalizationVersion, nodes: serialized }),
  );
}

/**
 * Deterministic context id for the subgraph reachable from `rootKey`
 * (SPEC 9.4). Canonical rooted traversal over sorted edge labels assigns
 * stable local node numbers; each node descriptor and its reference edges are
 * serialized once; the hash covers the canonical form.
 */
export function contextIdFor(
  doc: GraphDoc,
  rootKey: string,
  precomputedByKey?: ReadonlyMap<string, GraphNode>,
): string {
  const byKey =
    precomputedByKey ?? new Map(doc.nodes.map((node) => [node.key, node]));
  if (!byKey.has(rootKey)) fail(`context root ${rootKey} is not in the graph`);

  const numbers = new Map<string, number>();
  const order: string[] = [];
  // Iterative preorder DFS so deep graphs cannot overflow the JS call stack.
  const stack: string[] = [rootKey];
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (numbers.has(key)) continue;
    numbers.set(key, order.length);
    order.push(key);
    const node = byKey.get(key);
    if (node === undefined) fail(`edge reaches missing node ${key}`);
    const sortedEdges = sortedEdgesOf(node.edges);
    for (let i = sortedEdges.length - 1; i >= 0; i -= 1) {
      const target = sortedEdges[i]!.target;
      if (!numbers.has(target)) stack.push(target);
    }
  }

  const serialized = order.map((key) => {
    const node = byKey.get(key);
    const number = numbers.get(key);
    if (node === undefined || number === undefined)
      fail(`internal numbering failure at ${key}`);
    return [
      number,
      node.name,
      node.version,
      node.sourceId,
      sortedEdgesOf(node.edges).map((edge) => {
        const target = numbers.get(edge.target);
        if (target === undefined)
          fail(`edge ${edge.name} of ${key} was not numbered`);
        return [edge.name, target];
      }),
    ];
  });

  return `ctx1_${sha512Hex(canonicalJson({ v: doc.canonicalizationVersion, nodes: serialized }))}`;
}

/** Precompute node lookup and deterministic context IDs once for an entire graph. */
export function computeContextIds(doc: GraphDoc): {
  byKey: Map<string, GraphNode>;
  contextByKey: Map<string, string>;
} {
  const byKey = new Map(doc.nodes.map((node) => [node.key, node]));
  const contextByKey = new Map<string, string>();
  for (const node of doc.nodes) {
    contextByKey.set(node.key, contextIdFor(doc, node.key, byKey));
  }
  return { byKey, contextByKey };
}

function isSortedEdges(edges: readonly GraphEdge[]): boolean {
  for (let i = 1; i < edges.length; i += 1) {
    if (compareEdges(edges[i - 1]!, edges[i]!) > 0) return false;
  }
  return true;
}

function sortedEdgesOf(edges: readonly GraphEdge[]): readonly GraphEdge[] {
  return isSortedEdges(edges) ? edges : [...edges].sort(compareEdges);
}

function compareEdges(a: GraphEdge, b: GraphEdge): number {
  return compareStrings(a.name, b.name) || compareStrings(a.target, b.target);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fail(message: string): never {
  throw new ZyrkError("ZYRK_INTERNAL", message);
}

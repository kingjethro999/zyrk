/**
 * Rich workspace `--filter` / `--filter-prod` selector parsing and graph queries.
 *
 * Supports pnpm-style selectors:
 * - Exact names & globs (`@ws/app`, `@ws/*`)
 * - Directory selectors (`{packages/app}`, `{packages/*}`, `./packages/app`, `../lib`)
 * - Git changed selectors (`[HEAD~1]`, `[origin/main]`)
 * - Graph traversal (`app...` deps, `...core` dependents, `...mid...` both)
 * - Exclude-self traversal (`app^...`, `...^core`, `...^mid^...`)
 * - Negation (`!legacy`, `!{packages/legacy}`)
 * - Production-only edge walks (`--filter-prod`)
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { ZyrkError } from "../errors.ts";
import {
  workspaceScriptOrder,
  type WorkspaceImporter,
  type WorkspaceImporterPlan,
  type WorkspaceProject,
} from "./workspaces.ts";

export type WorkspaceFilterInput = {
  raw: string;
  prodOnly?: boolean;
};

export type WorkspaceFilterOptions = {
  cwd?: string;
  prodOnly?: boolean;
  /** Seam for deterministic tests; defaults to invoking git in `project.root`. */
  changedFiles?: (sinceRef: string, root: string) => readonly string[];
};

export type ParsedWorkspaceSelector = {
  raw: string;
  exclude: boolean;
  includeDependencies: boolean;
  includeDependents: boolean;
  excludeSelf: boolean;
  namePattern?: string;
  dirPattern?: string;
  sinceRef?: string;
};

function usage(message: string): never {
  throw new ZyrkError("ZYRK_USAGE", message, {
    remedy:
      "Provide a workspace name, glob (@ws/*), directory ({packages/*} or ./pkg), git ref ([HEAD~1]), or graph selector (app..., ...core, !legacy).",
  });
}

function validateGitRef(ref: string): void {
  if (!ref || ref.startsWith("-") || /[\s\0]/.test(ref)) {
    usage(`Unsafe or empty git ref in workspace filter: "[${ref}]".`);
  }
}

function isBareLocationSelector(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../")
  );
}

/** Parse one pnpm-compatible `--filter` selector string. */
export function parseWorkspaceSelector(raw: string): ParsedWorkspaceSelector {
  const trimmed = raw.trim();
  let start = 0;
  let end = trimmed.length;
  let exclude = false;
  if (trimmed.startsWith("!")) {
    exclude = true;
    start += 1;
  }
  let includeDependencies = false;
  let includeDependents = false;
  let excludeSelf = false;
  if (trimmed.slice(start, end).endsWith("...")) {
    includeDependencies = true;
    end -= 3;
    if (trimmed.slice(start, end).endsWith("^")) {
      excludeSelf = true;
      end -= 1;
    }
  }
  if (trimmed.slice(start, end).startsWith("...")) {
    includeDependents = true;
    start += 3;
    if (trimmed.slice(start, end).startsWith("^")) {
      excludeSelf = true;
      start += 1;
    }
  }

  let body = trimmed.slice(start, end);
  if (!body || body === "...") {
    usage(`Workspace filter "${raw}" must name a package, directory, or ref.`);
  }

  let sinceRef: string | undefined;
  let dirPattern: string | undefined;
  let namePattern: string | undefined;

  if (body.endsWith("]")) {
    const openBracket = body.lastIndexOf("[");
    if (openBracket !== -1) {
      const ref = body.slice(openBracket + 1, -1);
      validateGitRef(ref);
      sinceRef = ref;
      body = body.slice(0, openBracket);
    }
  }

  if (body.endsWith("}")) {
    const openBrace = body.lastIndexOf("{");
    if (openBrace !== -1) {
      const inner = body.slice(openBrace + 1, -1).trim();
      if (!inner) {
        usage(`Workspace filter "${raw}" has an empty directory selector {}.`);
      }
      dirPattern = inner;
      body = body.slice(0, openBrace);
    }
  }

  if (body.length > 0) {
    if (
      dirPattern === undefined &&
      sinceRef === undefined &&
      isBareLocationSelector(body)
    ) {
      dirPattern = body;
    } else {
      namePattern = body;
    }
  }

  if (
    namePattern === undefined &&
    dirPattern === undefined &&
    sinceRef === undefined
  ) {
    usage(`Workspace filter "${raw}" must name a package, directory, or ref.`);
  }

  return {
    raw,
    exclude,
    includeDependencies,
    includeDependents,
    excludeSelf,
    ...(namePattern !== undefined ? { namePattern } : {}),
    ...(dirPattern !== undefined ? { dirPattern } : {}),
    ...(sinceRef !== undefined ? { sinceRef } : {}),
  };
}

function defaultChangedFilesSince(sinceRef: string, root: string): string[] {
  validateGitRef(sinceRef);
  let diffOut = "";
  try {
    diffOut = execFileSync(
      "git",
      ["diff", "--name-only", "--relative", `${sinceRef}...HEAD`],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch {
    try {
      diffOut = execFileSync(
        "git",
        ["diff", "--name-only", "--relative", sinceRef],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new ZyrkError(
        "ZYRK_USAGE",
        `Cannot resolve changed files since git ref "${sinceRef}".`,
        {
          detail: { sinceRef, cause: detail },
          remedy:
            "Verify the git ref exists inside this repository and that git is installed.",
        },
      );
    }
  }
  const files = new Set<string>();
  for (const line of diffOut.split(/\r?\n/)) {
    const cleaned = line.trim().replaceAll("\\", "/");
    if (cleaned) files.add(cleaned);
  }
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const statusOut = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of statusOut.split(/\r?\n/)) {
      if (line.length < 4) continue;
      let entry = line.slice(3).trim();
      const arrow = entry.lastIndexOf(" -> ");
      if (arrow !== -1) entry = entry.slice(arrow + 4);
      if (entry.startsWith('"') && entry.endsWith('"')) {
        entry = entry.slice(1, -1);
      }
      const absFile = path.resolve(topLevel, entry);
      const rel = path.relative(root, absFile).split(path.sep).join("/");
      if (
        rel &&
        !rel.startsWith("..") &&
        !path.isAbsolute(rel) &&
        !/(?:^|\/)(?:node_modules|\.zyrk-local|\.zyrk)(?:\/|$)/.test(rel)
      ) {
        files.add(rel);
      }
    }
  } catch {
    // Working-tree status is best-effort after a valid git diff.
  }
  return [...files];
}

function collectReachable(
  starts: Iterable<string>,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const next = adjacency.get(id);
    if (!next) continue;
    for (const target of next) {
      if (!visited.has(target)) stack.push(target);
    }
  }
  return visited;
}

function matchesNamePattern(
  importer: WorkspaceImporter,
  pattern: string,
): boolean {
  const normalizedPattern = pattern.replace(/^\.\//, "").replace(/\/$/, "");
  const isGlob = /[*?\[{]/.test(pattern);
  const name = importer.manifest.name;
  if (isGlob) {
    if (name !== undefined && path.matchesGlob(name, pattern)) return true;
    return path.matchesGlob(importer.id, normalizedPattern);
  }
  return importer.id === normalizedPattern || name === pattern;
}

function matchesDirPattern(
  importer: WorkspaceImporter,
  dirPattern: string,
  root: string,
  cwd: string,
): boolean {
  const isGlob = /[*?\[{]/.test(dirPattern);
  if (isGlob) {
    const absPattern = path.resolve(cwd, dirPattern);
    const relFromRoot = path
      .relative(root, absPattern)
      .split(path.sep)
      .join("/")
      .replace(/\/$/, "");
    if (relFromRoot === "" || relFromRoot === ".") return true;
    if (path.matchesGlob(importer.id, relFromRoot)) return true;
    return path.matchesGlob(
      importer.id,
      dirPattern.replace(/^\.\//, "").replace(/\/$/, ""),
    );
  }
  const absTarget = path.resolve(cwd, dirPattern);
  const relFromRoot = path.relative(root, absTarget).split(path.sep).join("/");
  if (relFromRoot === "" || relFromRoot === ".") return true;
  if (relFromRoot.startsWith("..")) return false;
  return (
    importer.id === relFromRoot || importer.id.startsWith(`${relFromRoot}/`)
  );
}

function owningImportersForFiles(
  members: readonly WorkspaceImporter[],
  files: readonly string[],
): Set<string> {
  const matched = new Set<string>();
  for (const file of files) {
    const normalized = file.replace(/^\.\//, "").replaceAll("\\", "/");
    let best: WorkspaceImporter | undefined;
    for (const member of members) {
      if (normalized === member.id || normalized.startsWith(`${member.id}/`)) {
        if (!best || member.id.length > best.id.length) {
          best = member;
        }
      }
    }
    if (best) matched.add(best.id);
  }
  return matched;
}

function buildAdjacency(
  memberIds: ReadonlySet<string>,
  plan: readonly WorkspaceImporterPlan[],
  prodOnly: boolean,
): {
  depsById: Map<string, Set<string>>;
  dependentsById: Map<string, Set<string>>;
} {
  const depsById = new Map<string, Set<string>>();
  const dependentsById = new Map<string, Set<string>>();
  for (const id of memberIds) {
    depsById.set(id, new Set());
    dependentsById.set(id, new Set());
  }
  for (const entry of plan) {
    const fromId = entry.importer.id;
    if (!memberIds.has(fromId)) continue;
    for (const edge of entry.dependencies) {
      if (edge.selection.kind !== "local") continue;
      if (prodOnly && edge.kind === "dev") continue;
      const toId = edge.selection.importer;
      if (!memberIds.has(toId)) continue;
      depsById.get(fromId)!.add(toId);
      dependentsById.get(toId)!.add(fromId);
    }
  }
  return { depsById, dependentsById };
}

/**
 * Filter non-root workspace importers using exact/glob names, `{dir}` / `./path`
 * directory selectors, `[<git-ref>]` change selectors, `...` / `^` graph
 * closures, `!negation`, and optional prod-only edge traversal.
 */
export function filterWorkspaceImporters(
  project: WorkspaceProject,
  plan: readonly WorkspaceImporterPlan[],
  filters: ReadonlyArray<string | WorkspaceFilterInput>,
  options: WorkspaceFilterOptions = {},
): WorkspaceImporter[] {
  const members = project.importers.filter((item) => item.id !== ".");
  const memberIds = new Set(members.map((item) => item.id));
  const byId = new Map(members.map((item) => [item.id, item]));
  const cwd = options.cwd ?? project.root;
  const changedFilesFn = options.changedFiles ?? defaultChangedFilesSince;
  const changedCache = new Map<string, Set<string>>();

  const adjAll = buildAdjacency(memberIds, plan, false);
  const adjProd = buildAdjacency(memberIds, plan, true);

  const normalizedFilters: Array<{
    parsed: ParsedWorkspaceSelector;
    prodOnly: boolean;
  }> = filters.map((item) => {
    if (typeof item === "string") {
      return {
        parsed: parseWorkspaceSelector(item),
        prodOnly: options.prodOnly === true,
      };
    }
    return {
      parsed: parseWorkspaceSelector(item.raw),
      prodOnly: item.prodOnly ?? options.prodOnly === true,
    };
  });

  const expandSelector = (
    selector: ParsedWorkspaceSelector,
    prodOnly: boolean,
  ): Set<string> => {
    let candidates = members;
    if (selector.dirPattern !== undefined) {
      candidates = candidates.filter((item) =>
        matchesDirPattern(item, selector.dirPattern!, project.root, cwd),
      );
    }
    if (selector.sinceRef !== undefined) {
      let owning = changedCache.get(selector.sinceRef);
      if (!owning) {
        owning = owningImportersForFiles(
          members,
          changedFilesFn(selector.sinceRef, project.root),
        );
        changedCache.set(selector.sinceRef, owning);
      }
      candidates = candidates.filter((item) => owning.has(item.id));
    }
    if (selector.namePattern !== undefined) {
      candidates = candidates.filter((item) =>
        matchesNamePattern(item, selector.namePattern!),
      );
    }
    const direct = new Set(candidates.map((item) => item.id));
    if (direct.size === 0) return direct;
    const { depsById, dependentsById } = prodOnly ? adjProd : adjAll;
    const matched = new Set<string>(direct);
    if (selector.includeDependencies) {
      for (const id of collectReachable(direct, depsById)) matched.add(id);
    }
    if (selector.includeDependents) {
      for (const id of collectReachable(direct, dependentsById))
        matched.add(id);
    }
    if (
      selector.excludeSelf &&
      (selector.includeDependencies || selector.includeDependents)
    ) {
      for (const id of direct) matched.delete(id);
    }
    return matched;
  };

  const positive = normalizedFilters.filter((entry) => !entry.parsed.exclude);
  const negative = normalizedFilters.filter((entry) => entry.parsed.exclude);

  const selectedIds = new Set<string>();
  if (positive.length > 0) {
    for (const entry of positive) {
      for (const id of expandSelector(entry.parsed, entry.prodOnly)) {
        selectedIds.add(id);
      }
    }
  } else {
    for (const id of memberIds) selectedIds.add(id);
  }
  for (const entry of negative) {
    for (const id of expandSelector(entry.parsed, entry.prodOnly)) {
      selectedIds.delete(id);
    }
  }

  if (selectedIds.size === 0) return [];
  let orderedIds: string[];
  try {
    orderedIds = workspaceScriptOrder(plan).filter((id) => selectedIds.has(id));
  } catch {
    orderedIds = members
      .map((item) => item.id)
      .filter((id) => selectedIds.has(id));
  }
  return orderedIds.map((id) => byId.get(id)!);
}

/** pnpm-compatible peerDependencyRules parsing, matching, and grouped rendering. */
import { satisfies, validRange } from "semver";
import { ZyrkError } from "../errors.ts";
import type { UnmetPeer } from "../resolve/resolver.ts";

export type PeerDependencyRules = {
  allowAny?: string[];
  allowedVersions?: Record<string, string>;
  ignoreMissing?: string[];
};

export type PeerRenderStyle = { isTTY?: boolean; color?: boolean };

const ALLOWED_KEYS = new Set(["allowAny", "allowedVersions", "ignoreMissing"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(message?: string): never {
  throw new ZyrkError(
    "ZYRK_POLICY_DENIED",
    message ?? "Project zyrk.peerDependencyRules is malformed.",
    {
      remedy:
        "Use documented allowAny, allowedVersions, and ignoreMissing rules in package.json.",
    },
  );
}

function parsePatternList(value: unknown, field: string): string[] {
  if (!Array.isArray(value))
    malformed(`Project zyrk.peerDependencyRules.${field} must be an array.`);
  const out: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      CONTROL_CHAR_RE.test(item)
    )
      malformed(
        `Project zyrk.peerDependencyRules.${field} must contain non-empty strings without control characters.`,
      );
    out.push(item);
  }
  return out;
}

/** Validate and normalize `zyrk.peerDependencyRules` from package.json. */
export function parsePeerDependencyRules(
  raw: unknown,
): PeerDependencyRules | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) malformed();
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key))
      malformed(
        `Project zyrk.peerDependencyRules contains unknown field "${key}".`,
      );
  }
  const rules: PeerDependencyRules = {};
  if (raw.allowAny !== undefined) {
    rules.allowAny = parsePatternList(raw.allowAny, "allowAny");
  }
  if (raw.ignoreMissing !== undefined) {
    rules.ignoreMissing = parsePatternList(raw.ignoreMissing, "ignoreMissing");
  }
  if (raw.allowedVersions !== undefined) {
    if (!isPlainObject(raw.allowedVersions))
      malformed(
        "Project zyrk.peerDependencyRules.allowedVersions must be an object.",
      );
    const allowedVersions: Record<string, string> = {};
    for (const [selector, range] of Object.entries(raw.allowedVersions)) {
      if (
        selector.length === 0 ||
        CONTROL_CHAR_RE.test(selector) ||
        typeof range !== "string" ||
        range.length === 0 ||
        CONTROL_CHAR_RE.test(range) ||
        (range !== "*" && validRange(range) === null)
      ) {
        malformed(
          `Project zyrk.peerDependencyRules.allowedVersions entry for "${selector.replace(CONTROL_CHAR_GLOBAL_RE, " ")}" is invalid.`,
        );
      }
      allowedVersions[selector] = range;
    }
    rules.allowedVersions = allowedVersions;
  }
  return rules;
}

/** Match a package name against an exact name or `*`-wildcard pattern safely. */
export function matchesPeerPattern(name: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return name === pattern;
  // Split on `*` and scan linearly (avoids regex backtracking / ReDoS).
  const parts = pattern.split("*");
  let cursor = 0;
  const first = parts[0]!;
  if (!name.startsWith(first)) return false;
  cursor = first.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    const found = name.indexOf(part, cursor);
    if (found === -1) return false;
    cursor = found + part.length;
  }
  const last = parts[parts.length - 1]!;
  if (last.length === 0) return true;
  return name.endsWith(last) && name.length - last.length >= cursor;
}

function splitNameAndSpec(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return { name: spec };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** Return true when `peerDependencyRules` waives an unmet peer mismatch. */
export function isPeerAllowedByRules(
  unmet: UnmetPeer,
  rules: PeerDependencyRules | undefined,
): boolean {
  if (!rules) return false;
  if (
    rules.allowAny?.some((pattern) => matchesPeerPattern(unmet.peer, pattern))
  )
    return true;
  const allowedVersions = rules.allowedVersions;
  if (!allowedVersions) return false;
  const requester = splitNameAndSpec(unmet.requiredBy);
  for (const [selector, allowedRange] of Object.entries(allowedVersions)) {
    const sep = selector.lastIndexOf(">");
    let matched = false;
    if (sep === -1) {
      matched = matchesPeerPattern(unmet.peer, selector);
    } else {
      const parentSpec = selector.slice(0, sep).trim();
      const peerPattern = selector.slice(sep + 1).trim();
      if (!matchesPeerPattern(unmet.peer, peerPattern)) continue;
      const parent = splitNameAndSpec(parentSpec);
      if (!matchesPeerPattern(requester.name, parent.name)) continue;
      if (parent.version !== undefined && parent.version.length > 0) {
        if (
          requester.version === undefined ||
          !satisfies(requester.version, parent.version, {
            includePrerelease: true,
          })
        )
          continue;
      }
      matched = true;
    }
    if (
      matched &&
      (allowedRange === "*" ||
        satisfies(unmet.found, allowedRange, { includePrerelease: true }))
    ) {
      return true;
    }
  }
  return false;
}

/** Partition unmet peers into active (reported) and waived counts. */
export function filterUnmetPeers(
  unmet: readonly UnmetPeer[],
  rules: PeerDependencyRules | undefined,
): { active: UnmetPeer[]; waived: number } {
  if (!rules || unmet.length === 0) return { active: [...unmet], waived: 0 };
  const active: UnmetPeer[] = [];
  let waived = 0;
  for (const item of unmet) {
    if (isPeerAllowedByRules(item, rules)) waived += 1;
    else active.push(item);
  }
  return { active, waived };
}

function clean(value: string): string {
  return value.replace(CONTROL_CHAR_GLOBAL_RE, " ");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function paint(value: string, code: number, style: PeerRenderStyle): string {
  return style.isTTY && style.color !== false
    ? `\u001b[${code}m${value}\u001b[0m`
    : value;
}

/**
 * Render unmet peer dependencies as a deterministic, grouped pnpm-style tree.
 * Safe for both ANSI TTY output and plain redirected logs.
 */
export function renderPeerIssues(
  unmet: readonly UnmetPeer[],
  style: PeerRenderStyle = {},
): string {
  if (unmet.length === 0) return "";
  const groups = new Map<
    string,
    {
      peer: string;
      found: string;
      byRange: Map<string, Set<string>>;
    }
  >();
  for (const item of unmet) {
    const peer = clean(item.peer);
    const found = clean(item.found);
    const range = clean(item.range);
    const requiredBy = clean(item.requiredBy);
    const key = `${peer}\0${found}`;
    let group = groups.get(key);
    if (!group) {
      group = { peer, found, byRange: new Map() };
      groups.set(key, group);
    }
    let requesters = group.byRange.get(range);
    if (!requesters) {
      requesters = new Set();
      group.byRange.set(range, requesters);
    }
    requesters.add(requiredBy);
  }
  const sortedGroups = [...groups.values()].sort(
    (a, b) =>
      compareStrings(a.peer, b.peer) || compareStrings(a.found, b.found),
  );
  const lines: string[] = [
    `${paint("!", 33, style)} ${paint("Issues with peer dependencies found", 1, style)}`,
  ];
  for (const group of sortedGroups) {
    lines.push(
      `  ${paint("✕", 31, style)} unmet peer ${paint(group.peer, 1, style)} ${paint(`(found ${group.found})`, 2, style)}`,
    );
    const ranges = [...group.byRange.entries()].sort((a, b) =>
      compareStrings(a[0], b[0]),
    );
    for (let rIdx = 0; rIdx < ranges.length; rIdx += 1) {
      const [range, reqSet] = ranges[rIdx]!;
      const isLastRange = rIdx === ranges.length - 1;
      const branch = isLastRange ? "└─" : "├─";
      const rail = isLastRange ? "  " : "│ ";
      lines.push(
        `    ${paint(branch, 2, style)} wanted ${paint(range, 33, style)}`,
      );
      const requesters = [...reqSet].sort(compareStrings);
      for (let qIdx = 0; qIdx < requesters.length; qIdx += 1) {
        const req = requesters[qIdx]!;
        const reqBranch = qIdx === requesters.length - 1 ? "└─" : "├─";
        lines.push(
          `    ${paint(rail, 2, style)}   ${paint(reqBranch, 2, style)} ${req}`,
        );
      }
    }
  }
  lines.push(
    `  ${paint("hint:", 36, style)} ${paint("Silence expected mismatches with zyrk.peerDependencyRules in package.json.", 2, style)}`,
  );
  return `${lines.join("\n")}\n`;
}

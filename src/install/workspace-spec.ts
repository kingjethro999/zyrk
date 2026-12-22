/**
 * Mature `workspace:` protocol parsing, resolution, and publish rewriting.
 *
 * Supports:
 * - `workspace:*` / `workspace:^` / `workspace:~` / `workspace:<semver-range>`
 * - `workspace:<alias>@<range>` / `workspace:@scope/<alias>@<range>`
 * - `workspace:./relative/path` / `workspace:../relative/path`
 */
import * as path from "node:path";
import { satisfies, validRange } from "semver";
import { packageName } from "./lock.ts";
import type { WorkspaceImporter, WorkspaceProject } from "./workspaces.ts";

export type ParsedWorkspaceSpec =
  | { kind: "path"; relativePath: string }
  | { kind: "range"; alias?: string; range: string };

/**
 * Parse a `workspace:` bare specifier. Returns `null` when `spec` does not
 * use the `workspace:` protocol so callers can fall through.
 */
export function parseWorkspaceSpec(spec: string): ParsedWorkspaceSpec | null {
  if (!spec.startsWith("workspace:")) return null;
  const suffix = spec.slice("workspace:".length);
  if (
    suffix.startsWith(".") ||
    suffix.startsWith("/") ||
    /^[A-Za-z]:/.test(suffix)
  ) {
    return { kind: "path", relativePath: suffix };
  }
  const atIndex = suffix.indexOf("@", suffix.startsWith("@") ? 1 : 0);
  if (atIndex > 0) {
    const candidateAlias = suffix.slice(0, atIndex);
    const range = suffix.slice(atIndex + 1);
    if (packageName(candidateAlias)) {
      return { kind: "range", alias: candidateAlias, range };
    }
  }
  return { kind: "range", range: suffix };
}

/**
 * Resolve a `workspace:` specifier to a discovered non-root workspace member.
 * Rejects path escapes, unknown aliases, and unsatisfied version ranges via `onInvalid`.
 */
export function resolveWorkspaceSpec(
  spec: string,
  dependencyName: string,
  importer: WorkspaceImporter,
  project: WorkspaceProject,
  byName: ReadonlyMap<string, WorkspaceImporter>,
  onInvalid: (why: string) => never,
): WorkspaceImporter {
  const parsed = parseWorkspaceSpec(spec);
  if (!parsed) {
    onInvalid(
      `importer ${importer.id} has an invalid workspace reference ${dependencyName}`,
    );
  }
  if (parsed.kind === "path") {
    const relative = parsed.relativePath;
    if (
      !relative ||
      relative.includes("\\") ||
      relative.includes("\0") ||
      path.isAbsolute(relative) ||
      /^[A-Za-z]:/.test(relative)
    ) {
      onInvalid(
        `importer ${importer.id} has an unsafe workspace path reference ${dependencyName}`,
      );
    }
    const destination = path.resolve(importer.directory, relative);
    const local = project.importers.find(
      (item) => item.directory === destination && item.id !== ".",
    );
    if (!local) {
      onInvalid(
        `importer ${importer.id} workspace path for ${dependencyName} is not a discovered workspace package`,
      );
    }
    return local;
  }
  const targetName = parsed.alias ?? dependencyName;
  const local = byName.get(targetName);
  const range = parsed.range;
  if (
    !local ||
    !range ||
    (!["*", "^", "~"].includes(range) &&
      (!validRange(range) || !satisfies(local.manifest.version!, range)))
  ) {
    onInvalid(
      `importer ${importer.id} has an unsatisfied workspace reference ${dependencyName}`,
    );
  }
  return local;
}

/**
 * Rewrite a `workspace:` specifier for publishing (e.g. to npm).
 * Preserves npm aliasing when `targetName !== dependencyName` or when the
 * original spec addressed a sibling by relative path.
 */
export function rewriteWorkspaceSpecForPublish(
  spec: string,
  targetName: string,
  targetVersion: string,
  dependencyName: string,
): string {
  const parsed = parseWorkspaceSpec(spec);
  if (!parsed) return spec;
  if (parsed.kind === "path") {
    return targetName !== dependencyName
      ? `npm:${targetName}@${targetVersion}`
      : targetVersion;
  }
  const rewritten =
    parsed.range === "*"
      ? targetVersion
      : parsed.range === "^"
        ? `^${targetVersion}`
        : parsed.range === "~"
          ? `~${targetVersion}`
          : parsed.range;
  return parsed.alias !== undefined || targetName !== dependencyName
    ? `npm:${targetName}@${rewritten}`
    : rewritten;
}

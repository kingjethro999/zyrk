/** Report outdated direct dependencies without modifying project files. */
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { diff as semverDiff, maxSatisfying } from "semver";
import { createPalette, renderTable } from "../cli/terminal.ts";
import { findProjectBoundary } from "../config/paths.ts";
import { ZyrkError } from "../errors.ts";
import type { RegistryClient } from "../fetch/registry.ts";
import {
  discoverWorkspaces,
  filterWorkspaceImporters,
  findWorkspaceRoot,
  planWorkspaceDependencies,
  resolveCatalogSpec,
  selectWorkspaceImporters,
  type WorkspaceFilterInput,
  type WorkspaceProject,
} from "../install/workspaces.ts";
import { loadReleaseAgePolicy } from "../install/release-policy.ts";
import { lockedDirectVersions } from "../install/selections.ts";
import { gateReleaseAge } from "../resolve/release-age.ts";
import { CLI_JSON_SCHEMA_VERSION } from "../cli/help.ts";

export type OutdatedEntry = {
  package: string;
  current: string;
  wanted: string;
  latest: string;
  type: "dependencies" | "devDependencies" | "optionalDependencies";
  workspace?: string;
};

export type OutdatedOptions = {
  cwd: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  registry: RegistryClient;
  json?: boolean;
  isTTY?: boolean;
  stdout: { write(chunk: string): unknown };
};

type ManifestDeps = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const GROUPS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

function usage(message: string): never {
  throw new ZyrkError("ZYRK_USAGE", message, {
    remedy: "Run `zyrk outdated --help` for supported options.",
  });
}

async function runPool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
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
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (failed) throw firstError;
}

export async function runOutdatedCommand(
  options: OutdatedOptions,
): Promise<number> {
  const selectors: string[] = [];
  const filters: WorkspaceFilterInput[] = [];
  let recursive = false;
  let offline = false;
  let failOnOutdated = false;

  for (let i = 0; i < options.args.length; i += 1) {
    const arg = options.args[i]!;
    if (arg === "--workspace" || arg === "-w") {
      const value = options.args[i + 1];
      if (!value || value.startsWith("-"))
        usage("Select an exact workspace name or path after --workspace.");
      selectors.push(value);
      i += 1;
    } else if (arg.startsWith("--workspace=")) {
      const value = arg.slice(12);
      if (!value)
        usage("Select an exact workspace name or path after --workspace=.");
      selectors.push(value);
    } else if (arg === "--filter" || arg === "-F") {
      const value = options.args[i + 1];
      if (!value) usage("Provide a workspace filter pattern after --filter.");
      filters.push({ raw: value });
      i += 1;
    } else if (arg.startsWith("--filter=")) {
      const value = arg.slice(9);
      if (!value) usage("Provide a workspace filter pattern after --filter=.");
      filters.push({ raw: value });
    } else if (arg === "--filter-prod") {
      const value = options.args[i + 1];
      if (!value)
        usage("Provide a workspace filter pattern after --filter-prod.");
      filters.push({ raw: value, prodOnly: true });
      i += 1;
    } else if (arg.startsWith("--filter-prod=")) {
      const value = arg.slice(14);
      if (!value)
        usage("Provide a workspace filter pattern after --filter-prod=.");
      filters.push({ raw: value, prodOnly: true });
    } else if (arg === "--recursive" || arg === "-r") {
      recursive = true;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--exit-code") {
      failOnOutdated = true;
    } else {
      usage(`Unknown option for outdated: ${arg}.`);
    }
  }

  if (offline) {
    throw new ZyrkError(
      "ZYRK_OFFLINE_MISSING",
      "Cannot check outdated packages in offline mode.",
      {
        remedy:
          "Reconnect to the registry and rerun `zyrk outdated` without --offline.",
      },
    );
  }
  if (selectors.length && filters.length) {
    usage("Cannot combine --workspace with --filter; use one selection mode.");
  }

  const hasWsFlags = selectors.length > 0 || filters.length > 0 || recursive;
  const workspaceRoot = await findWorkspaceRoot(options.cwd);
  let workspace: WorkspaceProject | undefined;
  let targets: Array<{ id: string; directory: string; manifest: ManifestDeps }>;

  if (hasWsFlags) {
    if (!workspaceRoot || (recursive && selectors.length)) {
      usage("Use --workspace, --filter, or --recursive inside a workspace.");
    }
    workspace = await discoverWorkspaces(workspaceRoot);
    const chosen = filters.length
      ? filterWorkspaceImporters(
          workspace,
          planWorkspaceDependencies(workspace),
          filters,
          { cwd: options.cwd },
        )
      : recursive
        ? workspace.importers.filter((item) => item.id !== ".")
        : selectWorkspaceImporters(workspace, selectors);
    if (chosen.length === 0) {
      usage("No workspace importers were selected.");
    }
    targets = chosen.map((item) => ({
      id: item.id,
      directory: item.directory,
      manifest: item.manifest as ManifestDeps,
    }));
  } else {
    const boundary = await findProjectBoundary(options.cwd);
    if (!boundary) {
      throw new ZyrkError(
        "ZYRK_MANIFEST_INVALID",
        "Cannot find a project package.json.",
        { remedy: "Run `zyrk outdated` inside a project directory." },
      );
    }
    const manifest = JSON.parse(
      await readFile(path.join(boundary, "package.json"), "utf8"),
    ) as ManifestDeps;
    if (workspaceRoot) workspace = await discoverWorkspaces(workspaceRoot);
    const id =
      workspace?.importers.find((i) => i.directory === boundary)?.id ?? ".";
    targets = [{ id, directory: boundary, manifest }];
  }

  const lockRoot = workspaceRoot ?? targets[0]!.directory;
  const lockedVersions = await lockedDirectVersions(lockRoot);

  type Candidate = {
    pkg: string;
    range: string;
    current: string;
    type: OutdatedEntry["type"];
    workspace?: string;
  };
  const candidates: Candidate[] = [];
  const uniquePackages = new Set<string>();
  const multi = targets.length > 1;

  for (const target of targets) {
    for (const group of GROUPS) {
      const deps = target.manifest[group];
      if (!deps) continue;
      for (const [name, rawSpec] of Object.entries(deps).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        if (
          rawSpec.startsWith("workspace:") ||
          rawSpec.startsWith("file:") ||
          rawSpec.startsWith("link:")
        ) {
          continue;
        }
        const range =
          rawSpec.startsWith("catalog:") && workspace
            ? resolveCatalogSpec(workspace, name, rawSpec, target.id)
            : rawSpec;
        if (range.startsWith("npm:")) continue;
        const current = lockedVersions(target.id, name) ?? "missing";
        candidates.push({
          pkg: name,
          range,
          current,
          type: group,
          ...(multi ? { workspace: target.id } : {}),
        });
        uniquePackages.add(name);
      }
    }
  }

  // Report what `zyrk update` could select, so a policy that withholds a
  // version never shows it as an available update.
  const releaseAge = await loadReleaseAgePolicy({
    env: options.env,
    projectDir: options.cwd,
  });
  const metadata = releaseAge
    ? gateReleaseAge(
        options.registry,
        releaseAge,
        candidates.map(({ pkg, current }) => ({ name: pkg, version: current })),
      )
    : options.registry;
  const packuments = new Map<string, { versions: string[]; latest?: string }>();
  await runPool([...uniquePackages], 16, async (name) => {
    const doc = await metadata.packument(name);
    const versions = Object.keys(doc.versions ?? {});
    const latest = doc.distTags?.["latest"];
    packuments.set(name, {
      versions,
      ...(typeof latest === "string" ? { latest } : {}),
    });
  });

  const outdated: OutdatedEntry[] = [];
  for (const candidate of candidates) {
    const info = packuments.get(candidate.pkg);
    if (!info) continue;
    const wanted =
      maxSatisfying(info.versions, candidate.range) ?? candidate.current;
    const latest = info.latest ?? wanted;
    if (candidate.current !== wanted || candidate.current !== latest) {
      outdated.push({
        package: candidate.pkg,
        current: candidate.current,
        wanted,
        latest,
        type: candidate.type,
        ...(candidate.workspace !== undefined
          ? { workspace: candidate.workspace }
          : {}),
      });
    }
  }

  if (options.json) {
    options.stdout.write(
      `${JSON.stringify({
        schemaVersion: CLI_JSON_SCHEMA_VERSION,
        status: "ok",
        outdated,
      })}\n`,
    );
  } else if (outdated.length === 0) {
    options.stdout.write("All direct dependencies are up to date.\n");
  } else {
    const headers = multi
      ? ["Package", "Current", "Wanted", "Latest", "Type", "Workspace"]
      : ["Package", "Current", "Wanted", "Latest", "Type"];
    const style = {
      isTTY: options.isTTY === true,
      color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
    };
    const colorLatest = (current: string, latest: string): string => {
      if (!style.isTTY || !style.color) return latest;
      const palette = createPalette(style);
      const change = semverDiff(current, latest);
      if (change === "major" || change === "premajor")
        return palette.red(latest);
      if (change === "minor" || change === "preminor")
        return palette.yellow(latest);
      if (
        change === "patch" ||
        change === "prepatch" ||
        change === "prerelease"
      )
        return palette.green(latest);
      return latest;
    };
    const palette = createPalette(style);
    const rows = outdated.map((item) => {
      const base = [
        style.isTTY && style.color
          ? palette.magenta(palette.bold(item.package))
          : item.package,
        palette.dim(item.current),
        palette.cyan(item.wanted),
        colorLatest(item.current, item.latest),
        palette.dim(item.type),
      ];
      return multi ? [...base, palette.dim(item.workspace ?? ".")] : base;
    });
    options.stdout.write(renderTable(headers, rows, style));
  }

  return failOnOutdated && outdated.length > 0 ? 1 : 0;
}

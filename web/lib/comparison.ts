export type ComparisonRow = {
  aspect: string;
  zyrk: string;
  pnpm: string;
  yarn: string;
  bun: string;
  npm: string;
};

export type PublishedBenchmarkRow = {
  metric: string;
  bun: string;
  pnpm: string;
  yarn: string;
  npm: string;
};

export const managerComparison: readonly ComparisonRow[] = [
  {
    aspect: "Storage & linking",
    zyrk: "Per-user verified content store + dependency-context realizations linked into ordinary node_modules.",
    pnpm: "Global content-addressable store hard-linked into strict .pnpm layout in node_modules.",
    yarn: "Plug'n'Play zip cache by default (optional node-modules linker and global cache).",
    bun: "Global binary cache extracted with fast clonefile / hardlink copies into node_modules.",
    npm: "Per-project flat hoisted node_modules with an HTTP tarball cache.",
  },
  {
    aspect: "Verification before reuse",
    zyrk: "SHA-512 integrity + O_NOFOLLOW walk via worker_threads before reusing any cached realization.",
    pnpm: "Checks archive integrity on fetch and store metadata; trusts local store files during link.",
    yarn: "Checks checksums in yarn.lock and zip integrity on install.",
    bun: "Checks tarball integrity on download; optimized for minimal syscall overhead on warm cache.",
    npm: "Checks tarball integrity on download from cache or registry.",
  },
  {
    aspect: "Peer & context isolation",
    zyrk: "Context-keyed immutable realizations + zyrk.peerDependencyRules (allowAny, allowedVersions, ignoreMissing) + grouped peer tree.",
    pnpm: "Virtual store directories keyed by peer hash + peerDependencyRules / overrides:peer + grouped peer tree.",
    yarn: "Virtual package instances keyed by peer dependency set under PnP.",
    bun: "Hoisted node_modules by default; isolated install mode available in newer releases.",
    npm: "Flat hoisted resolution; strict peer conflict errors unless --legacy-peer-deps is passed.",
  },
  {
    aspect: "Lockfile compatibility",
    zyrk: "Portable package-lock.json compatible with npm v2/v3 imports; no host store paths.",
    pnpm: "Dedicated pnpm-lock.yaml with pnpm import support.",
    yarn: "Dedicated yarn.lock (YAML) with npm import support.",
    bun: "Dedicated bun.lock (text) or legacy bun.lockb.",
    npm: "Standard package-lock.json (v2/v3).",
  },
  {
    aspect: "Lifecycle script trust",
    zyrk: "Deny-by-default exact-source approvals (zyrk-workspace.json) + private mutable build copies.",
    pnpm: "Opt-in build allowlist (onlyBuiltDependencies / ignoredBuiltDependencies in v10+).",
    yarn: "Script execution controlled via enableScripts and build policies.",
    bun: "Trusted dependencies allowlist (trustedDependencies) blocks unknown scripts by default.",
    npm: "Lifecycle scripts run by default unless --ignore-scripts is set.",
  },
  {
    aspect: "Monorepo workspaces",
    zyrk: "Workspaces, catalog:, aliased/relative workspace:, --filter / --filter-prod (^, {dir}, [<git-ref>]), and topological --parallel (-j, --if-present, --no-bail, --aggregate-output, --dry-run).",
    pnpm: "Mature workspace protocol, catalog:, rich --filter graph queries, parallel and recursive execution.",
    yarn: "Workspaces, constraints, foreach, and version/release plugins.",
    bun: "Built-in workspaces with --filter and fast script execution.",
    npm: "Basic workspaces with --workspace / --workspaces (no DAG scheduler or catalog:).",
  },
  {
    aspect: "Warm install speed (honest view)",
    zyrk: "Cut from 141s → 16.5s (realizing 11.9s) on this 356-package web/ app (Node.js 24, verified reuse). Still slower than native-code managers.",
    pnpm: "Fast mature Node.js manager; minimal warm re-verification overhead.",
    yarn: "Very fast zero-installs and cached PnP restores.",
    bun: "Fastest cold/warm installs via Zig runtime and aggressive OS syscalls.",
    npm: "Baseline Node.js manager; heaviest disk writes on flat node_modules.",
  },
];

/**
 * Third-party 2026 community benchmarks (DEV Community & DeployHQ) testing a
 * ~200-dependency Next.js app and an ~800-dependency Turborepo monorepo.
 * Zyrk is intentionally excluded from this table because its same-host web/
 * measurements use a different project and hardware baseline.
 */
export const publishedBenchmarks: readonly PublishedBenchmarkRow[] = [
  {
    metric: "Medium app (~200 deps, cold)",
    bun: "2.1s",
    pnpm: "12.4s",
    yarn: "18.2s",
    npm: "46.1s",
  },
  {
    metric: "Large monorepo (~800 deps, cold)",
    bun: "4.8s",
    pnpm: "28.6s",
    yarn: "52.3s",
    npm: "134.2s",
  },
  {
    metric: "Large monorepo (warm cache)",
    bun: "1.2s",
    pnpm: "8.4s",
    yarn: "0.0s*",
    npm: "24.6s",
  },
  {
    metric: "Single project disk usage",
    bun: "461 MB",
    pnpm: "124 MB",
    yarn: "502 MB",
    npm: "487 MB",
  },
  {
    metric: "Lockfile format",
    bun: "bun.lock",
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    npm: "package-lock.json",
  },
];

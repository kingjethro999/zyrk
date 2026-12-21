export type ComparisonRow = {
  aspect: string;
  zyrk: string;
  pnpm: string;
  yarn: string;
  bun: string;
};

export const managerComparison: readonly ComparisonRow[] = [
  {
    aspect: "Storage & linking",
    zyrk: "Per-user verified content store + dependency-context realizations linked into ordinary node_modules.",
    pnpm: "Global content-addressable store hard-linked into strict .pnpm layout in node_modules.",
    yarn: "Plug'n'Play zip cache by default (optional node-modules linker and global cache).",
    bun: "Global binary cache extracted with fast clonefile / hardlink copies into node_modules.",
  },
  {
    aspect: "Verification before reuse",
    zyrk: "SHA-512 integrity + O_NOFOLLOW walk via worker_threads before reusing any cached realization.",
    pnpm: "Checks archive integrity on fetch and store metadata; trusts local store files during link.",
    yarn: "Checks checksums in yarn.lock and zip integrity on install.",
    bun: "Checks tarball integrity on download; optimized for minimal syscall overhead on warm cache.",
  },
  {
    aspect: "Peer & context isolation",
    zyrk: "Separate immutable realizations per sorted dependency-edge contextId hash.",
    pnpm: "Virtual store directories keyed by peer dependency hash inside node_modules/.pnpm.",
    yarn: "Virtual package instances keyed by peer dependency set under PnP.",
    bun: "Hoisted node_modules by default; isolated install mode available in newer releases.",
  },
  {
    aspect: "Lockfile compatibility",
    zyrk: "Portable package-lock.json compatible with npm v2/v3 imports; no host store paths.",
    pnpm: "Dedicated pnpm-lock.yaml with pnpm import support.",
    yarn: "Dedicated yarn.lock (YAML) with npm import support.",
    bun: "Dedicated bun.lock (text) or legacy bun.lockb.",
  },
  {
    aspect: "Lifecycle script trust",
    zyrk: "Deny-by-default exact-source approvals (zyrk-workspace.json) + private mutable build copies.",
    pnpm: "Opt-in build allowlist (onlyBuiltDependencies / ignoredBuiltDependencies in v10+).",
    yarn: "Script execution controlled via enableScripts and build policies.",
    bun: "Trusted dependencies allowlist (trustedDependencies) blocks unknown scripts by default.",
  },
  {
    aspect: "Monorepo workspaces",
    zyrk: "Standard package.json workspaces, catalog: protocol, root-only overrides, workspaces list, --filter (globs, closures, negation), --recursive, and --parallel.",
    pnpm: "Mature workspace protocol, rich --filter graph queries, parallel and recursive execution.",
    yarn: "Workspaces, constraints, foreach, and version/release plugins.",
    bun: "Built-in workspaces with --filter and fast script execution.",
  },
  {
    aspect: "Warm install speed (honest view)",
    zyrk: "Cut from 141s → 16.5s (realizing 11.9s) on this 356-package web/ app (Node.js 24, verified reuse). Still slower than native-code managers.",
    pnpm: "Fast mature Node.js manager; minimal warm re-verification overhead.",
    yarn: "Very fast zero-installs and cached PnP restores.",
    bun: "Fastest cold/warm installs via Zig runtime and aggressive OS syscalls.",
  },
];

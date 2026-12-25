export type DocsEntry = { id: string; title: string; text: string };
export const docsIndex: readonly DocsEntry[] = [
  {
    id: "getting-started",
    title: "Getting started",
    text: "Node.js 24 install.sh install.ps1 self-update GitHub release legacy npm 0.8.9 bootstrap install package.json project scripts dev frozen offline prerequisites",
  },
  {
    id: "how-it-works",
    title: "How it works",
    text: "Shared store verified source integrity immutable realizations dependency peer context node_modules portable lockfile transaction",
  },
  {
    id: "comparison",
    title: "Manager comparison",
    text: "pnpm bun yarn berry npm compare storage linking speed benchmark warm install cold monorepo disk usage verification lockfile scripts workspaces",
  },
  {
    id: "commands",
    title: "Command reference",
    text: "install i fetch add remove update outdated dedupe import run exec dev dlx create next turbopack list why licenses workspaces doctor approve-builds rebuild audit patch patch-commit repair store gc pin unpin projects forget deploy docker self-update completion --plan --check --exit-code --revoke --latest --workspace --filter --parallel --recursive publish pack",
  },
  {
    id: "workspaces-overrides",
    title: "Workspaces and overrides",
    text: "workspace workspaces list catalog catalogs catalog:default aliased relative path --filter -F --filter-prod --parallel -j --workspace-concurrency --no-topological --if-present --no-bail --aggregate-output --dry-run git ref glob closure negation recursive peerDependencyRules allowAny allowedVersions ignoreMissing eslint import from npm overrides nested selectors direct fingerprint root-only live members",
  },
  {
    id: "compatibility",
    title: "Compatibility",
    text: "Linux macOS Windows ACL Node.js Next.js 16.4.2 16.5.3 React 19.3.1 webpack turbopack native exports ELF N-API frameworks smoke gate platforms",
  },
  {
    id: "script-trust",
    title: "Script trust",
    text: "preinstall install postinstall approve-builds rebuild revoke deniedBuilds mutablePackages zyrk-workspace.json permissions sandbox private builds .zyrk-local minimumReleaseAge minimumReleaseAgeExclude release age quarantine supply chain",
  },
  {
    id: "patching-deploy",
    title: "Patching, recovery, and deploy",
    text: "patch patch-commit .zyrk/patches repair store verify full gc dry-run grace period deploy dist-runtime docker init build run Dockerfile completion bash zsh fish",
  },
  {
    id: "troubleshooting",
    title: "Troubleshooting",
    text: "ZYRK_LOCK_MISMATCH ZYRK_RESOLUTION_FAILED ZYRK_OFFLINE_MISSING ZYRK_STORE_CORRUPT ZYRK_GLOBAL_INSTALL_UNSUPPORTED ZYRK_RESOLVE_TIMEOUT_MS ZYRK_EXTRACT_TIMEOUT_MS ZYRK_REQUEST_TIMEOUT_MS ZYRK_FETCH_TIMEOUT_MS self-update source checkout network timeout deadline milliseconds slow connections missing script repair doctor global",
  },
  {
    id: "sources",
    title: "Sources and policies",
    text: "README security reporting contribution license compatibility evidence turbopack framework smoke github releases limitations",
  },
];

/** Local-only search: text is treated as data, never HTML or a regular expression. */
export function searchDocs(
  query: string,
  entries: readonly DocsEntry[] = docsIndex,
): readonly DocsEntry[] {
  const words = query
    .slice(0, 256)
    .trim()
    .toLocaleLowerCase("en")
    .split(/\s+/)
    .filter(Boolean);
  return entries.filter((entry) =>
    words.every((word) =>
      `${entry.title} ${entry.text}`.toLocaleLowerCase("en").includes(word),
    ),
  );
}

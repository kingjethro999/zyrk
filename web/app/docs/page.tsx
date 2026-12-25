import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { DocsNavigator, SectionNavigation } from "./docs-navigator";
import { DocsCodeBlock } from "./code-block";
import { BrandMark, SiteHeader } from "../site-header";
import { managerComparison, publishedBenchmarks } from "../../lib/comparison";

const repository = "https://github.com/kingjethro999/zyrk";

export const metadata: Metadata = {
  title: "Zyrk documentation — Getting started and compatibility",
  description:
    "Install Zyrk, understand its shared store and lockfiles, browse commands, and check current platform compatibility limits.",
};

const commands = [
  [
    "zyrk install / i",
    "Install the locked or newly resolved graph (--frozen-lockfile, --offline, --ignore-scripts, --lockfile-only, --plan, --omit=dev, -D, -E, --registry=URL).",
  ],
  [
    "zyrk fetch --frozen-lockfile",
    "Prefetch and verify locked sources without linking node_modules or running scripts (--offline supported).",
  ],
  [
    "zyrk add prettier",
    "Add dependencies transactionally (-D, -O, -E, --plan, --ignore-scripts, --lockfile-only).",
  ],
  [
    "zyrk remove prettier",
    "Remove direct dependencies and refresh the graph (--plan, --ignore-scripts, --lockfile-only).",
  ],
  [
    "zyrk update [pkg]",
    "Update dependencies within declared ranges, or jump to newest with --latest (--plan, -E).",
  ],
  [
    "zyrk outdated",
    "Report direct dependencies with newer wanted or latest versions (--workspace, --filter, --recursive, --exit-code, --json).",
  ],
  [
    "zyrk dedupe",
    "Re-resolve within declared ranges to collapse duplicate versions without editing package.json (--check, --plan).",
  ],
  [
    "zyrk import --from npm",
    "Adopt supported npm v2/v3 package-lock.json selections without reselecting versions.",
  ],
  [
    "zyrk run / zyrk dev",
    "Run a declared script in its package directory (--workspace, --filter, --filter-prod, --recursive, --parallel, -j, --no-topological, --if-present, --no-bail, --aggregate-output, --dry-run).",
  ],
  [
    "zyrk exec tsc --noEmit",
    "Run an installed local executable without fetching (--workspace, --filter, --filter-prod, --recursive, --parallel, -j, --no-topological, --no-bail, --aggregate-output, --dry-run).",
  ],
  ["zyrk dlx <package>", "Fetch and run a temporary tool environment."],
  [
    "zyrk create next-app web",
    "Scaffold a supported initializer and install dependencies with Zyrk.",
  ],
  [
    "zyrk next --turbopack",
    "Opt a supported Next.js project into external-store Turbopack roots.",
  ],
  [
    "zyrk list / why <pkg>",
    "Inspect the installed graph or explain why a package instance was selected (--workspace, --filter, --recursive, --json).",
  ],
  [
    "zyrk licenses",
    "Group installed packages by declared license from verified local sources (--workspace, --filter, --recursive, --json).",
  ],
  [
    "zyrk workspaces [list]",
    "List discovered workspace packages with version, relative path, local dependencies, and script count (--json).",
  ],
  [
    "zyrk doctor",
    "Run read-only diagnostics for project files, links, policy, and install state (--workspace, --filter, --recursive, --json).",
  ],
  [
    "zyrk approve-builds",
    "Review exact lifecycle build candidates without executing code (--all, --revoke <source-id...>).",
  ],
  [
    "zyrk rebuild --offline",
    "Rebuild the complete approved locked graph into a new private generation.",
  ],
  [
    "zyrk audit",
    "Query exact selected versions under the project privacy policy (--audit-level, --offline).",
  ],
  [
    "zyrk patch / patch-commit",
    "Open a private editing area for a package source and commit a portable patch.",
  ],
  [
    "zyrk repair --offline",
    "Reconstruct project links from verified locked sources without editing shared inodes.",
  ],
  [
    "zyrk store <action>",
    "Manage the per-user store: path, status, verify --full, gc [--dry-run], pin, unpin.",
  ],
  [
    "zyrk projects list / forget",
    "List registered projects or drop an explicit retention root.",
  ],
  [
    "zyrk deploy --out <dir>",
    "Export a supported self-contained production closure (--omit=dev, --files, --entry).",
  ],
  [
    "zyrk docker init/build/run",
    "Generate, build, and run a pinned Docker setup (SHA-256 Node image, SHA-512 CLI artifact).",
  ],
  [
    "zyrk self-update",
    "Update the zyrk executable itself from the latest verified GitHub release (--check, --force, --version).",
  ],
  [
    "zyrk completion <shell>",
    "Generate static bash, zsh, or fish completions without running package code or network calls.",
  ],
  ["zyrk --help", "Show the command list and global options."],
];

const compatibility: ReadonlyArray<{
  area: string;
  status: string;
  notes: ReactNode;
}> = [
  {
    area: "Node.js",
    status: "Node.js 24 or newer is required.",
    notes:
      "The published package uses compiled JavaScript and requires no native toolchain to install.",
  },
  {
    area: "Linux",
    status: "Initial target; Ubuntu CI gate is available.",
    notes:
      "Use a supported local filesystem. The store is scoped to the current OS user.",
  },
  {
    area: "macOS",
    status:
      "Full check gate runs in CI; native release support remains evidence-gated.",
    notes:
      "A passing CI check is not a complete filesystem and framework compatibility claim.",
  },
  {
    area: "Windows",
    status: "Native shared-store installs are currently unavailable.",
    notes:
      "CLI and packaging contract checks run, but shared installation is blocked pending an account-isolating ACL implementation.",
  },
  {
    area: "Next.js",
    status:
      "Pinned Linux x64 evidence for Next.js 16.4.2; this docs site runs Next.js 16.5.3 + React 19.3.1.",
    notes: (
      <>
        Webpack is verified; Turbopack requires the explicit{" "}
        <code>zyrk next --turbopack</code> adapter. This does not cover every
        Next version or platform.
      </>
    ),
  },
  {
    area: "Framework smoke gate",
    status: "Opt-in pinned Linux fixture (React, Vite, Vitest, Tailwind).",
    notes:
      "Uses native zyrk install with default deny policy and a recorded lock. Results apply only to the exact tested versions and platform.",
  },
  {
    area: "Native exports",
    status: "Narrow Linux x64 ELF64 N-API copy recipe only.",
    notes:
      "Other native formats, external libraries, loader paths, and host-path-dependent build outputs are unsupported.",
  },
  {
    area: "Other frameworks",
    status: "Use only pinned evidence listed in the compatibility guides.",
    notes:
      "Hermetic package fixtures do not establish universal framework or device support.",
  },
];

function Brand() {
  return (
    <Link className="docs-brand" href="/" aria-label="Zyrk home">
      <BrandMark />
      <span>zyrk</span>
    </Link>
  );
}

function SourceLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children} <span aria-hidden="true">↗</span>
    </a>
  );
}

export default function DocsPage() {
  return (
    <main className="docs-page">
      <a className="docs-skip-link" href="#docs-content">
        Skip to documentation
      </a>
      <SiteHeader active="docs" />

      <div className="docs-shell">
        <div className="docs-breadcrumb">
          <Link href="/">Home</Link>
          <span aria-hidden="true">/</span>
          <span>Documentation</span>
        </div>
        <header className="docs-hero">
          <p className="eyebrow">
            <span /> ZYRK DOCUMENTATION
          </p>
          <h1>
            Use Zyrk with
            <br />
            <em>the boundaries in view.</em>
          </h1>
          <p>
            Start with the supported workflow, then check what Zyrk does with
            your lockfile, shared store, lifecycle scripts, and platform.
          </p>
          <p className="docs-release-note">
            Pre-release software · Node.js 24+ · Compatibility is version- and
            platform-specific.
          </p>
        </header>

        <div className="docs-layout">
          <DocsNavigator />

          <article className="docs-content" id="docs-content">
            <section id="getting-started" className="docs-section">
              <p className="docs-kicker">01 · FIRST INSTALL</p>
              <h2>Install the CLI, then install the project.</h2>
              <p>
                Install the Zyrk executable from GitHub releases, then use Zyrk
                for project dependencies:
              </p>
              <p>
                Linux is the initial native install target. macOS runs on
                Node.js 24+ and passes CI while its native release checklist
                completes; Windows native shared-store installation waits on
                NTFS account-isolating ACL verification. Review compatibility
                before adopting.
              </p>
              <DocsCodeBlock
                code={
                  "curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh\nzyrk --version\nzyrk install"
                }
              />
              <p>
                On Windows PowerShell, use{" "}
                <code>
                  irm
                  https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.ps1
                  | iex
                </code>
                . Update later with <code>zyrk self-update</code> (or rerun the
                installer). The npm registry carries legacy{" "}
                <code>zyrk@0.8.9</code> only (
                <code>npm install --global zyrk@0.8.9</code>).
              </p>
              <p>
                Run project commands from the directory whose{" "}
                <code>package.json</code> declares the script. For a script in{" "}
                <code>web/package.json</code>, use <code>cd web</code> before{" "}
                <code>zyrk dev</code>.
              </p>
              <aside className="docs-callout docs-callout-warning">
                <strong>Windows limitation</strong>
                <p>
                  Windows native shared-store installation is not available yet.
                  Windows CLI and packaging tests do not mean{" "}
                  <code>zyrk install</code> is supported there.
                </p>
              </aside>
              <SectionNavigation id="getting-started" />
            </section>

            <section id="how-it-works" className="docs-section">
              <p className="docs-kicker">02 · THE STORAGE MODEL</p>
              <h2>Share verified content. Keep project graphs separate.</h2>
              <p>
                Zyrk records portable selections in{" "}
                <code>package-lock.json</code>, verifies sources before use, and
                reuses compatible dependency contexts from a store scoped to
                your OS account. Each project keeps its ordinary{" "}
                <code>node_modules</code> layout and imports.
              </p>
              <ul>
                <li>
                  The lock records selections and platform variants, not another
                  developer’s home directory or store path.
                </li>
                <li>
                  Different versions and peer-dependency contexts stay separate;
                  only matching verified realizations are reused.
                </li>
                <li>
                  Install publishes project changes transactionally and retains
                  the previous active graph when a supported step fails.
                </li>
                <li>
                  Sharing files is not unique to Zyrk: pnpm also uses hard
                  links. Zyrk’s model and safety trade-offs are documented in
                  the project README.
                </li>
              </ul>
              <SectionNavigation id="how-it-works" />
            </section>

            <section id="comparison" className="docs-section">
              <p className="docs-kicker">03 · COMPARISON</p>
              <h2>Zyrk compared to pnpm, Yarn, Bun, and npm.</h2>
              <p>
                Shared content storage already exists in tools like pnpm and
                Yarn. Zyrk focuses on verified per-user reuse, ordinary{" "}
                <code>node_modules</code> links, and portable npm-compatible
                locks—while staying honest about where mature or native-code
                managers are faster today.
              </p>
              <div className="comparison-wrap">
                <table className="comparison-table">
                  <thead>
                    <tr>
                      <th scope="col">Dimension</th>
                      <th scope="col" className="is-zyrk">
                        zyrk
                      </th>
                      <th scope="col">pnpm</th>
                      <th scope="col">Yarn v4</th>
                      <th scope="col">Bun</th>
                      <th scope="col">npm</th>
                    </tr>
                  </thead>
                  <tbody>
                    {managerComparison.map((row) => (
                      <tr key={row.aspect}>
                        <th scope="row">{row.aspect}</th>
                        <td className="is-zyrk">{row.zyrk}</td>
                        <td>{row.pnpm}</td>
                        <td>{row.yarn}</td>
                        <td>{row.bun}</td>
                        <td>{row.npm}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="benchmark-card">
                <div className="benchmark-heading">
                  <p className="eyebrow">
                    Published ecosystem baselines (2026)
                  </p>
                  <p>
                    Community benchmarks (DEV Community / DeployHQ) testing a
                    ~200-dependency Next.js app and an ~800-dependency Turborepo
                    monorepo. Zyrk is kept separate because its measurements ran
                    on this host against <code>web/</code> (356 packages, warm
                    install 141s → 16.5s).
                  </p>
                </div>
                <div className="comparison-wrap">
                  <table className="comparison-table benchmark-table">
                    <thead>
                      <tr>
                        <th scope="col">Metric</th>
                        <th scope="col">Bun (v1.4)</th>
                        <th scope="col">pnpm (v12)</th>
                        <th scope="col">Yarn (v4 Berry)</th>
                        <th scope="col">npm (v12)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {publishedBenchmarks.map((row) => (
                        <tr key={row.metric}>
                          <th scope="row">{row.metric}</th>
                          <td>{row.bun}</td>
                          <td>{row.pnpm}</td>
                          <td>{row.yarn}</td>
                          <td>{row.npm}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="comparison-note">
                  * Yarn v4 achieves near-zero warm restores when PnP
                  Zero-Installs are committed to Git.
                </p>
              </div>
              <SectionNavigation id="comparison" />
            </section>

            <section id="commands" className="docs-section">
              <p className="docs-kicker">04 · COMMANDS</p>
              <h2>Common project workflows</h2>
              <div className="docs-command-list">
                {commands.map(([command, description]) => (
                  <div className="docs-command-row" key={command}>
                    <code>{command}</code>
                    <span>{description}</span>
                  </div>
                ))}
              </div>
              <p>
                Use <code>zyrk &lt;script&gt;</code> as a shortcut for{" "}
                <code>zyrk run &lt;script&gt;</code>. Zyrk never installs
                packages globally; use npm directly for global tools. Registry
                publishing and account commands (<code>publish</code>,{" "}
                <code>unpublish</code>, <code>access</code>,{" "}
                <code>deprecate</code>, <code>dist-tag</code>,{" "}
                <code>owner</code>, <code>token</code>, <code>adduser</code>,{" "}
                <code>login</code>, <code>logout</code>, <code>whoami</code>,{" "}
                <code>ping</code>, <code>pack</code>) explicitly delegate to
                your npm CLI. Native commands show focused usage, options, and
                examples with <code>zyrk &lt;command&gt; --help</code>.
              </p>
              <SectionNavigation id="commands" />
            </section>

            <section id="workspaces-overrides" className="docs-section">
              <p className="docs-kicker">05 · WORKSPACES &amp; OVERRIDES</p>
              <h2>Manage multi-package repos and pinned overrides.</h2>
              <p>
                Standard <code>package.json</code> workspaces use one root lock
                and a recoverable transaction across every importer projection.
                Workspace packages stay live editable directories; independent
                registry closures continue to reuse shared realizations.
              </p>
              <DocsCodeBlock
                code={
                  'zyrk install\nzyrk workspaces list\nzyrk run --workspace app start\nzyrk run --filter "@ws/*" --parallel --aggregate-output test\nzyrk run --filter "app..." -j 4 --if-present build\nzyrk run --filter "{packages/*}[origin/main]" --dry-run check\nzyrk run --filter-prod "...core" --filter "!legacy" build\nzyrk run --recursive build\nzyrk import --from npm'
                }
              />
              <ul>
                <li>
                  Run install or dependency edits from the workspace root or a
                  member directory; root registry policy applies to every
                  member.
                </li>
                <li>
                  Reference sibling workspaces with <code>workspace:*</code>,{" "}
                  <code>workspace:^</code>, <code>workspace:~</code>, aliased{" "}
                  <code>workspace:@scope/pkg@^</code>, or relative paths{" "}
                  <code>workspace:../pkg</code>.
                </li>
                <li>
                  Use <code>--filter</code> (or <code>-F</code>) and{" "}
                  <code>--filter-prod</code> for exact names and relative paths,
                  globs (<code>@ws/*</code>), directory selectors (
                  <code>{"{packages/*}"}</code>), dependency closures (
                  <code>app...</code>), dependent closures (<code>...core</code>
                  ), exclude-self (<code>^</code>), changed-files selectors (
                  <code>[origin/main]</code>), and negation (
                  <code>!legacy</code>).
                </li>
                <li>
                  <code>--parallel</code> schedules selected packages in
                  topological dependency waves by default (breaking cycles
                  deterministically). Combine with{" "}
                  <code>-j / --workspace-concurrency &lt;n&gt;</code>,{" "}
                  <code>--no-topological</code>, <code>--if-present</code>,{" "}
                  <code>--no-bail</code>, <code>--aggregate-output</code>, and{" "}
                  <code>--dry-run</code>. Prefixed lines strip unsafe terminal
                  control sequences while preserving SGR colors.
                </li>
                <li>
                  Centralize versions across monorepo packages with root{" "}
                  <code>catalog</code> and named <code>catalogs</code> in{" "}
                  <code>package.json</code>, referenced as{" "}
                  <code>&quot;catalog:&quot;</code> or{" "}
                  <code>&quot;catalog:&lt;name&gt;&quot;</code>. Catalog changes
                  update the workspace manifest fingerprint so{" "}
                  <code>--frozen-lockfile</code> rejects drift.
                </li>
                <li>
                  Root <code>overrides</code> support exact specifications,
                  nested and version-qualified selectors, self rules (
                  <code>.</code>), and <code>$direct</code> references. Member
                  overrides are ignored, matching npm root-only policy.
                </li>
                <li>
                  Override rule order is recorded in the manifest fingerprint so
                  frozen installs reject policy drift.
                </li>
                <li>
                  Configure <code>zyrk.peerDependencyRules</code> in{" "}
                  <code>package.json</code> to waive expected peer mismatches
                  (matching pnpm&apos;s <code>allowAny</code>,{" "}
                  <code>allowedVersions</code> with bare or{" "}
                  <code>parent@range&gt;peer</code> selectors, and{" "}
                  <code>ignoreMissing</code>). Unwaived deep mismatches render
                  as a grouped tree on interactive terminals.
                </li>
              </ul>
              <DocsCodeBlock
                code={
                  '{\n  "zyrk": {\n    "peerDependencyRules": {\n      "allowedVersions": {\n        "eslint-plugin-import>eslint": "10",\n        "eslint-plugin-jsx-a11y>eslint": "10",\n        "eslint-plugin-react@7>eslint": "10"\n      }\n    }\n  }\n}'
                }
              />
              <SectionNavigation id="workspaces-overrides" />
            </section>

            <section id="compatibility" className="docs-section">
              <p className="docs-kicker">06 · COMPATIBILITY</p>
              <h2>Check the tested boundary before adopting.</h2>
              <p>
                CI results, framework fixtures, and native store behavior are
                separate evidence. A successful typecheck or package fixture
                does not establish a supported platform.
              </p>
              <table className="docs-compat-table">
                <thead>
                  <tr>
                    <th scope="col">Area</th>
                    <th scope="col">Current status and limits</th>
                  </tr>
                </thead>
                <tbody>
                  {compatibility.map((item) => (
                    <tr key={item.area}>
                      <th scope="row">{item.area}</th>
                      <td>
                        <b>{item.status}</b>
                        <small>{item.notes}</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <SectionNavigation id="compatibility" />
            </section>

            <section id="script-trust" className="docs-section">
              <p className="docs-kicker">07 · LIFECYCLE SCRIPTS</p>
              <h2>Review builds before they run.</h2>
              <p>
                Interactive install lets you select exact package build
                candidates. Press Enter to skip pending scripts. Headless
                installs also skip unapproved builds and report an intentionally
                unbuilt readiness state.
              </p>
              <p>
                <code>zyrk approve-builds</code> labels each exact source as
                pending, approved, or denied, shows its lifecycle commands, and
                names the policy scope behind that decision. A mandatory deny
                cannot be overridden and does not block approval of a separate
                permitted source.
              </p>
              <DocsCodeBlock
                code={
                  "zyrk approve-builds\nzyrk install\nzyrk rebuild --offline"
                }
              />
              <aside className="docs-callout">
                <strong>Approval is not a sandbox.</strong>
                <p>
                  Approved lifecycle scripts run with your OS account’s
                  permissions. Zyrk uses private project files for packages that
                  need writes; it does not confine arbitrary same-user code.
                </p>
              </aside>
              <p>
                Interactive and manual exact-source approvals are recorded in{" "}
                <code>zyrk-workspace.json</code>. User-level denies override
                project approvals. Revoke a previously granted source without
                running package code using{" "}
                <code>zyrk approve-builds --revoke &lt;source-id&gt;</code>,
                which records <code>deniedBuilds</code> in{" "}
                <code>zyrk-workspace.json</code>.
              </p>
              <p>
                Packages that need writes (and packages declaring{" "}
                <code>
                  &quot;zyrk&quot;: &#123; &quot;mutablePackages&quot;: [...]
                  &#125;
                </code>
                ) receive partial private copies under <code>.zyrk-local/</code>{" "}
                along with their dependencies and dependents; unrelated packages
                remain linked to the shared store.
              </p>
              <h3>Wait before taking new releases</h3>
              <p>
                Set <code>minimumReleaseAge</code> to keep recently published
                versions out of dependency selection, including transitive
                packages, exact pins, and <code>dlx</code> tools. It is off by
                default. Use minutes or a duration such as <code>12h</code> or{" "}
                <code>3d</code>.
              </p>
              <DocsCodeBlock
                code={
                  '{\n  "zyrk": {\n    "minimumReleaseAge": "3d",\n    "minimumReleaseAgeExclude": ["@your-scope/*"]\n  }\n}'
                }
              />
              <p>
                The same settings in your user configuration cover every
                project, and a project cannot relax them. Versions already in
                the lockfile are kept. Age is not evidence that a release is
                safe.
              </p>
              <SectionNavigation id="script-trust" />
            </section>

            <section id="patching-deploy" className="docs-section">
              <p className="docs-kicker">
                08 · PATCHING, RECOVERY &amp; DEPLOY
              </p>
              <h2>Patch privately, recover safely, export cleanly.</h2>
              <p>
                Commit portable source-bound patches under{" "}
                <code>.zyrk/patches/</code> while keeping{" "}
                <code>.zyrk-local/</code> private. Store cleanup uses recorded
                project roots, pins, leases, a coordination lock, and a 30-day
                grace period—preview with <code>zyrk store gc --dry-run</code>{" "}
                before collecting.
              </p>
              <DocsCodeBlock
                code={
                  "zyrk patch left-pad\nzyrk patch-commit <editing-dir>\nzyrk store verify --full\nzyrk store gc --dry-run\nzyrk deploy --out ./dist-runtime --omit=dev --files dist --entry dist/server.js\nzyrk completion bash > zyrk-completion.bash"
                }
              />
              <ul>
                <li>
                  <code>zyrk deploy</code> validates links stay inside the
                  output, excludes the host store, and rejects credentials or
                  escaping paths.
                </li>
                <li>
                  <code>zyrk docker init</code> requires a SHA-256-pinned Node
                  image and SHA-512-pinned CLI tarball, generating reviewable{" "}
                  <code>Dockerfile</code>, <code>.dockerignore</code>,{" "}
                  <code>zyrk-docker.json</code>, and <code>ZYRK_DOCKER.md</code>
                  .
                </li>
                <li>
                  <code>zyrk completion bash|zsh|fish</code> prints static
                  completions for built-in commands and global options without
                  network requests or package scripts.
                </li>
              </ul>
              <SectionNavigation id="patching-deploy" />
            </section>

            <section id="troubleshooting" className="docs-section">
              <p className="docs-kicker">09 · TROUBLESHOOTING</p>
              <h2>Start with the state Zyrk reports.</h2>
              <dl className="docs-troubleshooting">
                <div>
                  <dt>
                    <code>ZYRK_LOCK_MISMATCH</code>
                  </dt>
                  <dd>
                    Check that the manifest and lockfile belong together.
                    Restore the matching files or intentionally refresh
                    selections, then retry frozen install.
                  </dd>
                </div>
                <div>
                  <dt>Resolver or extraction deadline</dt>
                  <dd>
                    For <code>ZYRK_RESOLUTION_FAILED</code> with a
                    resolution-deadline message, increase{" "}
                    <code>ZYRK_RESOLVE_TIMEOUT_MS</code> (1–900000 ms). Archive
                    extraction uses <code>ZYRK_EXTRACT_TIMEOUT_MS</code>{" "}
                    (1–900000 ms); request and whole-fetch deadlines use{" "}
                    <code>ZYRK_REQUEST_TIMEOUT_MS</code> and{" "}
                    <code>ZYRK_FETCH_TIMEOUT_MS</code> (1–3600000 ms).
                  </dd>
                </div>
                <div>
                  <dt>
                    <code>ZYRK_STORE_CORRUPT</code>
                  </dt>
                  <dd>
                    A cached object, manifest, or realization failed
                    verification before reuse. Inspect with{" "}
                    <code>zyrk store verify --full</code>, then reconstruct
                    replacement instances with <code>zyrk repair</code>; never
                    edit shared store files in place.
                  </dd>
                </div>
                <div>
                  <dt>
                    <code>ZYRK_GLOBAL_INSTALL_UNSUPPORTED</code>
                  </dt>
                  <dd>
                    Zyrk intentionally rejects global installs. Use{" "}
                    <code>npm install --global &lt;package&gt;</code> directly.
                  </dd>
                </div>
                <div>
                  <dt>
                    <code>self-update</code> from a source checkout
                  </dt>
                  <dd>
                    <code>zyrk self-update</code> refuses to modify a TypeScript
                    source checkout. Update checkouts with <code>git pull</code>
                    , or install a released build with <code>install.sh</code>.
                  </dd>
                </div>
                <div>
                  <dt>
                    <code>ZYRK_OFFLINE_MISSING</code>
                  </dt>
                  <dd>
                    Reconnect to the configured registry and run{" "}
                    <code>zyrk install</code> to verify and cache required
                    sources. Retry offline after the online install succeeds.
                  </dd>
                </div>
                <div>
                  <dt>Script is not declared</dt>
                  <dd>
                    Run the command from the project that declares it, or use{" "}
                    <code>
                      zyrk run --workspace &lt;name&gt; &lt;script&gt;
                    </code>{" "}
                    from a workspace root.
                  </dd>
                </div>
                <div>
                  <dt>Install completed with builds skipped</dt>
                  <dd>
                    Review exact candidates with{" "}
                    <code>zyrk approve-builds</code>, then run{" "}
                    <code>zyrk rebuild --offline</code> when the sources and
                    commands are trusted.
                  </dd>
                </div>
                <div>
                  <dt>Need global package installation</dt>
                  <dd>
                    Zyrk intentionally rejects global installs. Use{" "}
                    <code>npm install --global &lt;package&gt;</code> directly.
                  </dd>
                </div>
              </dl>
              <p>
                Start with <code>zyrk doctor</code> for read-only project
                diagnostics. Use <code>zyrk repair</code> only when you intend
                to reconstruct the project from verified locked sources.
              </p>
              <SectionNavigation id="troubleshooting" />
            </section>

            <section id="sources" className="docs-section docs-sources">
              <p className="docs-kicker">10 · SOURCES</p>
              <h2>Read the detailed contract.</h2>
              <p>
                This site’s quick guide is maintained with the CLI source. The
                README and compatibility reports contain the detailed behavior,
                fixtures, and known limitations.
              </p>
              <div>
                <SourceLink href={`${repository}#readme`}>
                  Project README
                </SourceLink>
                <SourceLink
                  href={`${repository}/blob/main/docs/compatibility-gates.md`}
                >
                  Compatibility gates
                </SourceLink>
                <SourceLink
                  href={`${repository}/blob/main/docs/next-compatibility.md`}
                >
                  Next.js evidence
                </SourceLink>
                <SourceLink
                  href={`${repository}/blob/main/docs/next-turbopack.md`}
                >
                  Turbopack guide
                </SourceLink>
                <SourceLink
                  href={`${repository}/blob/main/docs/framework-smoke.md`}
                >
                  Framework smoke gate
                </SourceLink>
                <SourceLink href={`${repository}/blob/main/SECURITY.md`}>
                  Security reporting
                </SourceLink>
              </div>
              <SectionNavigation id="sources" />
            </section>
          </article>
        </div>
      </div>

      <footer className="docs-footer">
        <Brand />
        <span>Pre-release · Node.js 24+</span>
        <Link href="/">Back to overview ↑</Link>
      </footer>
    </main>
  );
}

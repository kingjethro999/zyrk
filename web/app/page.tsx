import type { ReactNode } from "react";
import Link from "next/link";
import { CopyCommand } from "./copy-command";
import { PlatformGuide } from "./platform-guide";
import { BrandMark, SiteHeader } from "./site-header";
import { managerComparison, publishedBenchmarks } from "../lib/comparison";

const repo = "https://github.com/kingjethro999/zyrk";
const bootstrap =
  "curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh";

function FeatureIcon({ kind }: { kind: string }) {
  const paths: Record<string, ReactNode> = {
    store: (
      <>
        <path d="m4 8 8-4 8 4-8 4-8-4Z" />
        <path d="M4 8v8l8 4 8-4V8M12 12v8" />
      </>
    ),
    graph: (
      <>
        <circle cx="6" cy="6" r="2" />
        <circle cx="18" cy="6" r="2" />
        <circle cx="12" cy="18" r="2" />
        <path d="M8 7.5 10.8 16M16 7.5 13.2 16M8 6h8" />
      </>
    ),
    lock: (
      <>
        <rect x="4" y="10" width="16" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
      </>
    ),
    globe: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
      </>
    ),
    terminal: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3m6 0h4" />
      </>
    ),
    check: (
      <>
        <path d="m4 12 5 5L20 6" />
        <circle cx="12" cy="12" r="9" />
      </>
    ),
  };

  return (
    <span className="feature-icon" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths[kind] ?? paths.store}
      </svg>
    </span>
  );
}

const features = [
  {
    icon: "store",
    label: "SHARED STORAGE",
    title: "One verified source store",
    body: "Package files are verified and kept in a store scoped to your OS account, ready for compatible projects to reuse.",
  },
  {
    icon: "graph",
    label: "DEPENDENCY CONTEXTS",
    title: "Exact graphs stay separate",
    body: "Different versions and peer-dependency contexts get distinct realizations, so one project cannot change another project’s selection.",
  },
  {
    icon: "lock",
    label: "REVIEWED BUILDS",
    title: "Scripts need a decision",
    body: "Dependency lifecycle scripts are reviewed before execution. Approved builds use private project files; approval is not a sandbox.",
  },
  {
    icon: "globe",
    label: "PORTABLE LOCKS",
    title: "No personal store paths",
    body: "The portable lock records package selections rather than links into one developer’s home directory or machine-specific store.",
  },
  {
    icon: "terminal",
    label: "FAMILIAR RUNTIME",
    title: "Keep normal Node imports",
    body: "Projects keep node_modules and ordinary CJS, ESM, and package-script workflows. No custom loader or import rewrite is required.",
  },
  {
    icon: "check",
    label: "RECOVERABLE CHANGES",
    title: "Install as a transaction",
    body: "Lockfile and project changes are journaled. Failed resolution, source verification, or approved builds leave the prior graph active.",
  },
];

const commands = [
  { command: "zyrk install", detail: "Install the project graph" },
  { command: "zyrk add prettier", detail: "Add a package to the project" },
  { command: "zyrk dev", detail: "Run a declared project script" },
  {
    command: "zyrk create next-app web",
    detail: "Scaffold, then install with Zyrk",
  },
  {
    command: "zyrk deploy --out dist-runtime",
    detail: "Export a self-contained production closure",
  },
  {
    command: "zyrk self-update",
    detail: "Update the CLI from GitHub releases",
  },
];

function StoreIllustration() {
  return (
    <div
      className="store-illustration"
      role="img"
      aria-label="A verified shared package source connects to independent project dependency graphs"
    >
      <div className="illustration-grid" />
      <svg
        className="connection-lines"
        viewBox="0 0 660 470"
        fill="none"
        aria-hidden="true"
      >
        <path d="M330 205C260 163 220 135 143 121M330 205c71-42 110-70 187-84M330 245c-62 59-111 82-190 117m190-117c61 59 110 82 190 117" />
        <circle cx="143" cy="121" r="5" />
        <circle cx="517" cy="121" r="5" />
        <circle cx="140" cy="362" r="5" />
        <circle cx="520" cy="362" r="5" />
      </svg>
      <div className="source-node">
        <span className="source-glyph">
          <BrandMark />
        </span>
        <span className="node-kicker">ZYRK USER STORE</span>
        <strong>Verified sources</strong>
        <span className="node-caption">Reusable package content</span>
      </div>
      <div className="project-node node-one">
        <span className="node-kicker">PROJECT 01</span>
        <strong>web-app</strong>
        <span className="node-caption">
          <i /> node_modules
        </span>
      </div>
      <div className="project-node node-two">
        <span className="node-kicker">PROJECT 02</span>
        <strong>api-service</strong>
        <span className="node-caption">
          <i /> node_modules
        </span>
      </div>
      <div className="project-node node-three">
        <span className="node-kicker">PROJECT 03</span>
        <strong>design-system</strong>
        <span className="node-caption">
          <i /> node_modules
        </span>
      </div>
      <div className="project-node node-four">
        <span className="node-kicker">PROJECT 04</span>
        <strong>tooling</strong>
        <span className="node-caption">
          <i /> node_modules
        </span>
      </div>
      <div className="float-note note-top">
        <span>✓</span> source integrity checked
      </div>
      <div className="float-note note-bottom">
        <span>↗</span> dependency context preserved
      </div>
      <div className="illustration-caption">
        ONE USER STORE <span>·</span> PROJECT-LOCAL GRAPHS
      </div>
    </div>
  );
}

function TerminalExample() {
  return (
    <div
      className="terminal-card"
      aria-label="Example Zyrk installation progress"
    >
      <div className="terminal-titlebar">
        <span className="terminal-lights" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>project — zsh</span>
        <span className="terminal-tag">ZYRK</span>
      </div>
      <div className="terminal-content">
        <p>
          <span className="shell-prompt">$</span> zyrk install
        </p>
        <p className="terminal-phase">› zyrk: Preparing installation</p>
        <p className="terminal-phase">› zyrk: Verifying package sources</p>
        <p className="terminal-phase">› zyrk: Preparing shared realizations</p>
        <p className="terminal-phase">› zyrk: Linking project dependencies</p>
        <div className="terminal-divider" />
        <p className="terminal-done">
          ✓ Installed from the verified shared store.
        </p>
        <p className="terminal-note">
          Your project still uses <code>node_modules</code> and normal imports.
        </p>
        <p className="terminal-end">
          <span className="shell-prompt">$</span>
          <i />
        </p>
      </div>
      <div className="terminal-bottom">
        <span>EXAMPLE OUTPUT</span>
        <span>PROJECT IMPORTS UNCHANGED</span>
      </div>
    </div>
  );
}

export default function Home() {
  return (
    <main id="top">
      <a className="site-skip-link" href="#main-content">
        Skip to main content
      </a>
      <SiteHeader active="home" />

      <section className="hero" id="main-content">
        <div className="hero-inner">
          <div className="hero-copy">
            <p className="eyebrow">
              <span /> NPM-COMPATIBLE PACKAGE MANAGEMENT
            </p>
            <h1>
              One verified store.
              <br />
              Projects that stay <em>yours.</em>
            </h1>
            <p className="hero-description">
              Zyrk reuses verified package sources and compatible dependency
              contexts across your projects. Keep your normal{" "}
              <code>node_modules</code>, package scripts, and Node imports.
            </p>
            <div className="hero-actions">
              <a className="button button-primary" href="#get-started">
                Get started <span aria-hidden="true">→</span>
              </a>
              <Link
                className="button button-secondary"
                href="/docs#getting-started"
              >
                Read the guide
              </Link>
            </div>
            <div className="quick-install" id="get-started">
              <div className="quick-install-label">
                <span aria-hidden="true">⌘</span> Bootstrap the CLI · Node.js
                24+
              </div>
              <p className="platform-gate">
                <strong>Platform status:</strong> The CLI runs anywhere Node.js
                24+ is installed. Linux is the initial native store target,
                macOS passes CI while its native checklist completes, and
                Windows native installs wait on NTFS ACL isolation.
              </p>
              <CopyCommand command={bootstrap} />
              <p>
                On Windows PowerShell use <code>install.ps1</code>. npm carries
                legacy <code>zyrk@0.8.9</code> only. Use{" "}
                <code>zyrk install</code> to install your project dependencies.
              </p>
            </div>
            <p className="pre-release-note">
              <span>●</span> Pre-release software. Review compatibility notes
              before adopting.
            </p>
          </div>
          <StoreIllustration />
        </div>
      </section>

      <section className="trust-rail" aria-label="Zyrk design principles">
        <div>
          <span>01</span>
          <strong>Verified sources</strong>
        </div>
        <div>
          <span>02</span>
          <strong>Exact project graphs</strong>
        </div>
        <div>
          <span>03</span>
          <strong>Ordinary Node.js imports</strong>
        </div>
      </section>

      <PlatformGuide />

      <section className="features-section page-section" id="features">
        <div className="section-intro">
          <p className="eyebrow">
            A familiar workflow, a different storage model
          </p>
          <h2>
            Package management,
            <br />
            <em>with the boundaries in view.</em>
          </h2>
          <p>
            Zyrk keeps source verification, dependency context, and project
            files explicit—without asking application code to change how it
            imports packages.
          </p>
        </div>
        <div className="features-grid">
          {features.map((feature, index) => (
            <article className="feature-card" key={feature.title}>
              <div className="feature-card-top">
                <FeatureIcon kind={feature.icon} />
                <span>0{index + 1}</span>
              </div>
              <p className="card-label">{feature.label}</p>
              <h3>{feature.title}</h3>
              <p className="card-body">{feature.body}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="comparison-section" id="comparison">
        <div className="comparison-inner page-section">
          <div className="comparison-heading">
            <p className="eyebrow">How Zyrk compares</p>
            <h2>
              Built alongside pnpm, Yarn, Bun, and npm.
              <br />
              <em>Trade-offs in the open.</em>
            </h2>
            <p>
              Shared content storage is not a new idea. Each manager makes a
              different bet between speed, compatibility, verification, and
              runtime layout.
            </p>
          </div>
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
              <p className="eyebrow">Published ecosystem baselines (2026)</p>
              <p>
                Reference figures from community benchmarks (DEV Community /
                DeployHQ) on a ~200-dependency Next.js app and an
                ~800-dependency Turborepo monorepo. Zyrk is omitted here because
                it was measured on a different host and project (
                <code>web/</code>, 356 packages, warm install 141s → 16.5s).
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
              * Yarn v4 reports near-zero warm restores when
              Plug&apos;n&apos;Play Zero-Installs are committed directly to Git.
            </p>
          </div>
          <p className="comparison-note">
            Warm install figure was measured on this host against{" "}
            <code>web/</code> (356 packages, 21,980 files / 424 MiB, all reused)
            before and after removing O(N²) context hashing and moving SHA-512
            verification to worker threads. Press <code>?</code> anywhere on the
            site for keyboard shortcuts.
          </p>
        </div>
      </section>

      <section className="workflow-section" id="workflow">
        <div className="workflow-inner page-section">
          <div className="workflow-heading">
            <p className="eyebrow">What happens during install</p>
            <h2>
              Resolve. Verify.
              <br />
              <em>Link the project.</em>
            </h2>
            <p>
              The store is shared per OS user. The selected dependency graph and
              its links remain specific to each project.
            </p>
            <Link className="text-link" href="/docs#how-it-works">
              Explore the install model <span>↗</span>
            </Link>
          </div>
          <div className="workflow-steps">
            <article>
              <span className="step-count">01</span>
              <div>
                <h3>Resolve exact selections</h3>
                <p>
                  Read the manifest and portable lock, then prepare a finite
                  dependency graph.
                </p>
              </div>
              <span className="step-token">package.json → lock</span>
            </article>
            <article>
              <span className="step-count">02</span>
              <div>
                <h3>Verify package sources</h3>
                <p>
                  Check archive integrity and paths before source content can
                  enter the shared store.
                </p>
              </div>
              <span className="step-token">integrity → source</span>
            </article>
            <article>
              <span className="step-count">03</span>
              <div>
                <h3>Build compatible contexts</h3>
                <p>
                  Keep versions and peer contexts isolated; reuse only matching
                  verified realizations.
                </p>
              </div>
              <span className="step-token">graph → realizations</span>
            </article>
            <article>
              <span className="step-count">04</span>
              <div>
                <h3>Link project dependencies</h3>
                <p>
                  Expose the selected graph through the project’s normal
                  node_modules layout.
                </p>
              </div>
              <span className="step-token">links → imports</span>
            </article>
          </div>
        </div>
      </section>

      <section className="trust-model-section" id="trust-model">
        <div className="trust-model-inner page-section">
          <div className="trust-model-heading">
            <p className="eyebrow">Know what each guarantee means</p>
            <h2>
              Integrity is a check.
              <br />
              <em>Approval is still trust.</em>
            </h2>
            <p>
              Zyrk verifies selected bytes and protects shared storage, but it
              cannot decide whether a package is trustworthy for your project.
              Approved package scripts run with your OS account permissions.
            </p>
            <Link className="text-link" href="/docs#script-trust">
              Review the script trust boundary <span>↗</span>
            </Link>
          </div>
          <div className="trust-model-flow">
            <article>
              <span className="trust-model-count">01</span>
              <p className="card-label">SOURCE ARCHIVE</p>
              <h3>Integrity and paths checked</h3>
              <p>
                Zyrk checks the selected archive digest and extraction paths.
                That does not mean the package is harmless or security reviewed.
              </p>
            </article>
            <span className="trust-model-arrow" aria-hidden="true">
              →
            </span>
            <article>
              <span className="trust-model-count">02</span>
              <p className="card-label">SHARED REALIZATION</p>
              <h3>Exact context kept immutable</h3>
              <p>
                Matching dependency contexts can reuse one realization.
                Incompatible versions and peer bindings remain separate.
              </p>
            </article>
            <span className="trust-model-arrow" aria-hidden="true">
              →
            </span>
            <article>
              <span className="trust-model-count">03</span>
              <p className="card-label">PROJECT STATE</p>
              <h3>Writable work stays private</h3>
              <p>
                Projects use normal node_modules links. Approved builds use
                private writable files; script approval is permission, not a
                sandbox.
              </p>
            </article>
          </div>
        </div>
      </section>

      <section className="commands-section page-section" id="commands">
        <div className="commands-heading">
          <p className="eyebrow">Use the commands you came for</p>
          <h2>
            Keep your workflow.
            <br />
            <em>Change the install.</em>
          </h2>
          <p>
            Use Zyrk to add packages, run project scripts, or scaffold an app.
            The project keeps its usual package files and runtime.
          </p>
          <Link className="text-link" href="/docs#commands">
            Browse the command guide <span>↗</span>
          </Link>
        </div>
        <div className="command-showcase">
          <div className="showcase-header">
            <span>ZYRK IN YOUR PROJECT</span>
            <span>NODE.JS WORKFLOW</span>
          </div>
          {commands.map((item, index) => (
            <div className="showcase-row" key={item.command}>
              <span className="showcase-index">0{index + 1}</span>
              <div>
                <code>{item.command}</code>
                <span>{item.detail}</span>
              </div>
              <span className="showcase-arrow" aria-hidden="true">
                ↗
              </span>
            </div>
          ))}
          <TerminalExample />
        </div>
      </section>

      <section className="principles-section page-section" id="principles">
        <div className="principles-title">
          <p className="eyebrow">The Zyrk approach</p>
          <h2>
            Reuse content.
            <br />
            <em>Respect context.</em>
          </h2>
        </div>
        <div className="principles-grid">
          <article>
            <span className="principle-mark">A</span>
            <h3>Shared source, separate instance</h3>
            <p>
              Verified file content can be shared. Dependency-aware realizations
              stay distinct when peer bindings or versions differ.
            </p>
          </article>
          <article>
            <span className="principle-mark">B</span>
            <h3>Portable project state</h3>
            <p>
              Locks describe selected packages and platform variants; they do
              not encode another developer’s home directory or store path.
            </p>
          </article>
          <article>
            <span className="principle-mark">C</span>
            <h3>Honest readiness</h3>
            <p>
              Unapproved builds remain unbuilt. Zyrk reports that state and
              gives you a deliberate path to review and approve scripts.
            </p>
          </article>
          <article>
            <span className="principle-mark">D</span>
            <h3>Measure before claiming</h3>
            <p>
              Performance and storage savings need reproducible comparisons.
              Zyrk does not promise a speedup without those measurements.
            </p>
          </article>
        </div>
      </section>

      <section className="closing-section">
        <div className="closing-art" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
        <div className="closing-content">
          <p className="eyebrow">Start with your next project</p>
          <h2>
            Make shared storage
            <br />
            <em>part of your workflow.</em>
          </h2>
          <p>
            Bootstrap the Zyrk CLI, then install your project graph with Zyrk
            itself.
          </p>
          <div className="closing-actions">
            <Link className="button button-light" href="/docs">
              Read the documentation <span>↗</span>
            </Link>
            <a className="button button-glass" href={repo}>
              View Zyrk on GitHub <span>↗</span>
            </a>
          </div>
          <div className="closing-command">
            <code>{bootstrap}</code>
            <span>CLI bootstrap</span>
          </div>
        </div>
      </section>

      <footer className="site-footer">
        <div className="footer-main">
          <div className="footer-brand-block">
            <a className="brand footer-brand" href="#top">
              <BrandMark />
              <span>zyrk</span>
            </a>
            <p>
              An npm-compatible package manager built around verified, shared
              package storage.
            </p>
            <span className="footer-status">
              <i /> PRE-RELEASE · NODE.JS 24+
            </span>
          </div>
          <div className="footer-column">
            <h3>Documentation</h3>
            <Link href="/docs#getting-started">Getting started</Link>
            <Link href="/docs#commands">Command reference</Link>
            <Link href="/docs#workspaces-overrides">
              Workspaces &amp; overrides
            </Link>
            <Link href="/docs#patching-deploy">Deploy &amp; Docker</Link>
            <Link href="/docs#compatibility">Compatibility</Link>
          </div>
          <div className="footer-column">
            <h3>Project</h3>
            <a href={repo}>GitHub repository</a>
            <a href={`${repo}/releases`}>Releases</a>
            <a href={`${repo}/issues`}>Report an issue</a>
            <a href={`${repo}/blob/main/SECURITY.md`}>Security policy</a>
          </div>
          <div className="footer-column">
            <h3>Package</h3>
            <a href="https://www.npmjs.com/package/zyrk">zyrk on npm</a>
            <a href={`${repo}/blob/main/LICENSE`}>MIT license</a>
            <a href={`${repo}/blob/main/README.md`}>README</a>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© 2026 Zyrk contributors</span>
          <span>Built for ordinary Node.js projects.</span>
          <a href="#top">Back to top ↑</a>
        </div>
      </footer>
    </main>
  );
}

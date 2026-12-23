# zyrk

[![CI](https://github.com/kingjethro999/zyrk/actions/workflows/ci.yml/badge.svg)](https://github.com/kingjethro999/zyrk/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An npm-compatible package manager built around **one verified package store per
OS user**, with dependency-aware package instances linked into projects.

**Pre-release and under active construction.** `zyrk install` installs project
dependencies through verified shared storage; `dlx` and `create` run one-off
tools. Check `zyrk --help` and the limitations below before adopting it.

## Why zyrk exists

A developer often works on several Node.js projects with overlapping
dependencies. zyrk's intended default is to verify package sources once, keep
them in a per-user store, and assemble each project's dependency graph through
links. Different versions and peer dependency contexts remain separate.

Application code keeps using ordinary imports. There is no custom Node.js
loader, privileged daemon, or manual mount setup in the intended development
model.

Sharing files is an established approach: pnpm also uses hard links. zyrk makes
the shared store, exact dependency context, mutation rules, and cleanup contract
central to its design. Storage savings, speed, and framework compatibility will
be reported only after reproducible measurements and compatibility tests.

### The name and the idea

The project began as **snpm**, short for “space-efficient npm.” That name was
already in use, so it became **nexu**; npm's package-name similarity policy
then blocked publishing that name, and the project became **zyrk**. The names
changed, while the goal stayed the same: make shared package storage practical,
careful, and useful in everyday Node.js development.

## Try the current CLI

Install the latest release (Linux / macOS):

```bash
curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.ps1 | iex
```

```bash
zyrk --help
zyrk --version
```

The installer downloads the package tarball attached to the newest
[GitHub release](https://github.com/kingjethro999/zyrk/releases), checks it
against the release's SHA-256 file, and places the `zyrk` executable with
`npm install --global`. The digest detects a corrupt download; it is published
beside the tarball and is not a signature. Run the installer again to update,
or pin a release with `sh -s -- --version vX.Y.Z` (`-Version vX.Y.Z` in
PowerShell).

**npm is a legacy channel.** The npm registry carries zyrk only up to
`0.8.9` and cannot be used to update further; newer versions are published
as GitHub releases only. `npm install -g zyrk@0.8.9` (or the installer's
`--npm` / `-Npm` switch) still installs that older version.

Native commands also provide focused help without starting an install or
initializing the store. For example, use `zyrk install --help`,
`zyrk docker init --help`, or `zyrk store --help`. Registry publishing and
account commands are delegated to npm, so their help remains npm's own. The
`zyrk <script>` shortcut is listed by `zyrk run --help` and is equivalent to
`zyrk run <script>`.

Requires **Node.js 24 or newer**. Published packages contain compiled JavaScript. A checkout runs TypeScript
through Node's native type stripping; the check gate also builds and tests the
source-free package layout. Installing zyrk requires no native toolchain.

From a checkout:

```bash
git clone https://github.com/kingjethro999/zyrk.git zyrk
cd zyrk
curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh
zyrk install --frozen-lockfile
zyrk --help
zyrk --version
```

The installer bootstraps the `zyrk` executable from the latest GitHub release
(on Windows PowerShell, use `install.ps1`; npm carries legacy `0.8.9` only).
Project dependencies are installed by zyrk itself. On a fresh checkout,
bootstrap the CLI first because the source checkout's own development
dependencies are needed to run its local CLI.

**Platform boundary:** Linux is the initial native shared-store target. macOS
remains evidence-gated, and Windows native project installation is unavailable
until its account-isolating ACL implementation passes real filesystem tests.
The installers above can bootstrap the CLI for inspection; they are not a
claim that native project installation is ready on every listed platform.

### Install project dependencies

```bash
zyrk install                     # dependencies + devDependencies
zyrk install react               # add and save a registry package
zyrk install -D typescript        # save a development dependency
zyrk i --frozen-lockfile          # require an unchanged compatible lock
zyrk install --offline --frozen-lockfile
zyrk install --omit=dev           # project production roots only
zyrk install --plan               # preview changes without writing them
zyrk install --lockfile-only      # write selections without installing
```

zyrk resolves exact versions, verifies archive integrity before extraction, and
creates dependency-aware realizations in the per-user store. Project
`node_modules` contains links to those realizations. Two projects selecting the
same dependency context reuse the same files; incompatible versions and peer
contexts stay separate. Normal CJS and ESM imports continue to work.

`package-lock.json` records npm selections plus a `zyrk` extension. Warm installs
reuse compatible locked selections; frozen installs reject drift. Non-frozen
installation can adopt supported npm v2/v3 lockfiles without reselecting versions.
Offline installs use locked verified sources and fail if an input is missing.
Manifest, lock, and projection changes are journaled for process-crash recovery;
a failed resolution, verification, or build-policy check keeps the prior graph.

Dependency `preinstall`, `install`, and `postinstall` scripts (plus implicit
`binding.gyp` builds) are supported. In an interactive terminal, `zyrk install`
shows the exact candidates and lets you select which scripts to run. Press Enter
to skip all pending scripts and continue with an intentionally unbuilt install.
Headless installs also skip unapproved scripts and report that readiness state.
Review candidates separately with:

```bash
zyrk approve-builds                # inspect exact sources and commands; executes no package code
zyrk approve-builds esbuild        # approve reviewed candidates by package name
zyrk install
zyrk rebuild --offline             # rebuild the complete approved locked graph
```

The review labels every exact source as `PENDING`, `APPROVED`, or `DENIED`,
shows its lifecycle commands, and names the policy scope that made the decision.
Review mode never runs package code. A mandatory deny cannot be selected and
does not prevent a separate permitted source from being approved.

Approvals are local to the exact graph, sources, patch contents, and script
policy. Interactive selections are written to the checked-in
`zyrk-workspace.json` file with exact package source identities, so collaborators
can reuse the review alongside the lockfile. Manual `zyrk approve-builds
<package>` approvals are recorded there too. Mandatory user denies override
project approvals. Approved scripts run with your account's permissions;
permission is not a sandbox. A package that needs writes gets a private copy
under `.zyrk-local/`, together with its dependencies (a build may write into
them) and the packages that depend on it (their links must reach the copy).
Every other package stays linked to the shared store. Each install removes the
private copies it replaced, except ones a running `zyrk run` session uses.
Build failure keeps the previous project graph active. `--ignore-scripts`
explicitly publishes an **intentionally unbuilt** installation. Root install
hooks never run automatically. A project can request runtime writable packages
with `"zyrk": { "mutablePackages": ["package-name"] }`; those packages and the
packages that depend on them get private copies the same way.

`zyrk-workspace.json` is portable review state, not a machine-specific store
manifest. It records each approved package name, version, and exact source ID;
the file can be committed with `package-lock.json` so collaborators do not have
to repeat the same approval for the same verified source. User-level denials
still take precedence.

### Wait before taking new releases

Malicious releases are often found and pulled soon after publishing. A minimum
release age keeps versions published more recently than that out of dependency selection,
including transitive dependencies, exact pins, and `dlx` / `create` tools. It is
off unless you set it. In the root `package.json`:

```json
{
  "zyrk": {
    "minimumReleaseAge": "3d",
    "minimumReleaseAgeExclude": ["@your-scope/*", "urgent-fix@1.2.3"]
  }
}
```

The value is whole minutes or a duration in `m`, `h`, `d`, or `w`. Exclusions
name a package, one exact version, or a whole scope. The same two settings in
your user configuration (`~/.config/zyrk/config.json` on Linux) apply to every
project. Both rules are enforced, each with its own exclusions, so a project can
be stricter than your user setting but cannot relax it.

zyrk selects the newest version that is old enough and names direct dependencies
it held back. If nothing old enough matches, the install fails with
`ZYRK_POLICY_DENIED` instead of falling through to the fresh release. A registry
that reports no publish times fails the same way; exclude its scope if you trust
it. `zyrk outdated` leaves withheld versions out.

The policy governs new selections. Versions already in `package-lock.json` are
kept, so frozen and offline installs do not change; review lockfile changes from
other people as usual. Publish times come from the registry, and age is not
evidence that a release is safe. Packages modified inside the window need the
registry's full metadata document, which makes resolving them slower.

### Run project scripts

Use `zyrk run <script>` or the package-manager shortcut `zyrk <script>`; both
use the same project-script policy, installed-generation checks, and local
binary path. Run the shortcut from a directory whose `package.json` declares
that script; for example, run `cd web` before `zyrk dev` when the script belongs
to `web/package.json`. Arguments after `--` are passed to the script:

```bash
zyrk dev
zyrk test -- --watch
zyrk run build
```

Default registry and authentication settings are loaded from user/project
`.npmrc` for installation, dependency edits, `dlx`, and `create`. Environment
token placeholders are supported. Credentials are restricted to their configured
scheme, host, port, and path; redirects cannot expand that scope. Use
`--registry=https://your-registry.example/` on install for an explicit registry.
Scoped registries route metadata, exact sources, imports and tool commands by
the real package name, including aliases. Advisory requests are partitioned by
registry; private names never fall back to a public endpoint. Disabled TLS
verification is rejected before lookup. Git sources and non-workspace local sources remain unsupported;
they fail explicitly. Optional dependencies incompatible with the selected platform
are omitted; missing packages, integrity failures, and other optional failures
remain errors. Platform-specific optional packages that do not match this machine
are summarized once after installation; these are normal variants for packages
supporting multiple operating systems and CPUs. Locks retain exact
platform-qualified optional variants; each machine
selects its compatible local closure without rewriting the lock or recording store
paths. Older platform-pruned locks need an intentional non-frozen refresh; incomplete
npm locks must be freshly resolved before portable adoption. macOS, Windows, and
broad framework compatibility have not passed their release gates.

Zyrk writes the npm-compatible lock layout alongside its portable graph. Peer
dependencies are placed beside or above their consumers, as npm requires. If
an older Zyrk lock makes `npm ci` report missing peer packages, run
`zyrk install --lockfile-only` with the updated CLI to refresh that layout
without installing dependencies or running lifecycle scripts.

### Workspaces

Standard `package.json` workspaces use one root lock and a recoverable transaction
for all importer projections. Workspace packages remain editable live directories;
registry closures independent of live sources can still use shared realizations.
Run install or dependency edits from the root or a member directory. Root settings
and registry policy apply to every member.

```bash
zyrk install
zyrk run --workspace app start       # exact workspace name or relative path
zyrk run --recursive build           # dependency-first member scripts
cd packages/app
zyrk add package-name                # edit this importer, preserve other selections
```

Frozen/offline installs, live peers, patches, mutable registry packages, inspection,
and repair have workspace fixtures. Builds that reach live workspace sources are
blocked before execution. Existing npm v2/v3 workspace `package-lock.json` selections can be adopted with
`zyrk import --from npm`, preserving exact versions, aliases and live members.
Adoption validates the complete graph before project changes; npm shrinkwrap
precedence and unsupported bundled/external links fail explicitly. Workspace-root production exports include live member closures and assets. Recursive execution supports
member scripts. `--workspace` takes an exact name or path; `--filter` also accepts
globs, dependency and dependent closures (`app...`, `...core`), directories
(`{packages/app}`), changes since a Git ref (`[main]`), and negation (`!legacy`).

`--plan` previews a change for the whole workspace and names the member each
manifest edit belongs to. `zyrk dedupe` reselects every member's dependencies
within their declared ranges; `zyrk dedupe --check` exits 1 when versions could
be collapsed and writes nothing to manifests or the lock.

### Run a one-off tool

```bash
zyrk dlx <package>[@version] [args...]
zyrk create <initializer>[@version] [args...]
```

When running from source, replace `zyrk` with `node bin/zyrk.js`.

`dlx` resolves the requested package and its dependencies, verifies downloaded
archives, creates a dependency-aware tool graph, and launches the selected
JavaScript, shell, or native executable bin entry with the supplied arguments. Its temporary projection is
removed afterward; verified sources and shared realizations remain in the
store.

`create` maps initializer names to their `create-*` packages. For example,
`vite` maps to `create-vite`, while a scoped initializer stays in its scope.
Initializers run from an independent writable private closure so copied templates
can be edited without modifying verified store files. The temporary closure is
removed afterward; generic `dlx` tools continue to use immutable shared files.

For `create next-app`, the native adapter accepts resolved create-next-app
15.x and 16.x releases, whose official CLI provides `--skip-install`; the real
scaffold check covers 16.4.2. Other versions fail before execution. zyrk passes the official `--skip-install` flag to
create-next-app, validates the generated project manifest, then installs its
dependencies through zyrk using the same store and registry configuration. An
explicit `--skip-install` leaves the generated project uninstalled.
The private initializer displays `Using zyrk.` for native installation, or
`Scaffolding only; dependency installation skipped.` for an explicit skip. This
adapts verified upstream display statements without changing shared source
files, installer execution, generated metadata, or unrelated npm text. An
unrecognized display contract fails before the initializer runs. Conflicting
`--use-npm`, `--use-pnpm`, `--use-yarn`, and `--use-bun` selections require an
explicit `--skip-install`; remove them to install with zyrk. The official
flag can select create-next-app's configuration defaults instead of prompting
for each choice; pass its explicit configuration flags to customize them. Its
interactive project-name prompt remains available. Supply an explicit target
for nested or existing empty directories; automatic interactive discovery is
limited to one newly created direct child directory. If generation exits without
a valid manifest, zyrk reports failure and retains any generated files for review.

For Next.js 16.4.2 with dependencies in the external shared store, use
`zyrk run dev -- --webpack` and `zyrk run build -- --webpack`, or explicitly opt
into Turbopack with `zyrk next --turbopack` before normal `zyrk run dev` / build.
The [Turbopack guide](docs/next-turbopack.md) explains the experimental additional
roots, preserved configuration, portable local-state lookup, and deployment
boundary. The [Next compatibility report](docs/next-compatibility.md) records
the tested scaffold, native install, build and HTTP runtime. These checks cover
Linux x64; they do not establish universal framework or device support.

Other initializers control their own dependency-install step and may invoke
another package manager. Use their skip-install option, when available, then run
`zyrk install` in the generated project to keep installation native to zyrk.
Compatibility depends on the selected tool:
closures declaring install lifecycle scripts, implicit native builds, or bundled
install hooks are blocked. Dependency executables are available on the tool
PATH. Parent cancellation terminates the supervised process group with bounded
escalation on POSIX systems.

These commands run the tool's code with your account's permissions. The tool
working directory is your current directory. A temporary tool projection is
not a sandbox.

### Current command coverage

| Commands                                                                                                                            | Behavior                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `install`, `i`, `add`, `remove`, `update`                                                                                           | Resolve or reuse exact selections; publish verified dependencies transactionally.                                         |
| `import --from npm`                                                                                                                 | Adopt supported npm v2/v3 lock selections without changing versions.                                                      |
| `fetch --frozen-lockfile`                                                                                                           | Prefetch verified locked sources without running scripts or publishing a projection.                                      |
| `run`, `exec`                                                                                                                       | Execute project scripts or installed binaries; `exec` never fetches.                                                      |
| `dlx`, `create`                                                                                                                     | Verify and run temporary tool closures.                                                                                   |
| `outdated`, `dedupe`                                                                                                                | Report available direct updates; collapse duplicate versions within declared ranges.                                      |
| `licenses`                                                                                                                          | Group installed packages by the license they declare, from verified local sources.                                        |
| `workspaces`                                                                                                                        | List workspace members, their local dependencies, and catalogs.                                                           |
| `list`, `why`, `doctor`                                                                                                             | Inspect selected dependencies, dependency paths, and project health.                                                      |
| `approve-builds`, `rebuild`                                                                                                         | Review and approve exact build candidates; build a new private generation.                                                |
| `audit`                                                                                                                             | Query exact selected versions under the project privacy policy; distinguish unavailable service from no known advisories. |
| `patch`, `patch-commit`                                                                                                             | Create a private editing area and portable source-bound patch; apply on reinstall.                                        |
| `repair`                                                                                                                            | Re-fetch corrupt locked sources and publish a new realization closure without editing existing shared inodes.             |
| `store path/status/verify/gc/pin/unpin`, `projects list/forget`                                                                     | Inspect storage, verify content, and manage explicit retention roots.                                                     |
| `deploy`, `docker init/build/run`                                                                                                   | Export supported production closures or generate and invoke a pinned Docker setup.                                        |
| `next --turbopack`                                                                                                                  | Opt a supported Next.js project into external-store Turbopack roots.                                                      |
| `completion bash\|zsh\|fish`                                                                                                        | Generate static shell completions for built-in commands and global options.                                               |
| `self-update`                                                                                                                       | Update the zyrk executable itself from the latest GitHub release (SHA-256 verified).                                      |
| `publish`, `unpublish`, `access`, `deprecate`, `dist-tag`, `owner`, `token`, `adduser`, `login`, `logout`, `whoami`, `ping`, `pack` | Explicitly delegate to your npm CLI.                                                                                      |

### Patches, recovery, and cleanup

```bash
zyrk patch package-name            # prints a private editing directory
# Edit files in that directory, then:
zyrk patch-commit <editing-directory>
zyrk install                       # refresh the lock and apply the patch privately
zyrk install --offline --frozen-lockfile

zyrk doctor
zyrk store verify --full
zyrk repair                        # preserve locked versions, publish replacement instances
zyrk store gc --dry-run
zyrk store gc
```

Commit `package.json`, `package-lock.json`, and `.zyrk/patches/` artifacts.
Keep `.zyrk-local/` out of version control: it contains approvals, private builds,
logs, and local install state. Patches bind to verified source manifests; changed
patches invalidate frozen selections. Other projects retain their selected
package instances. Repair retains incident evidence and replaces corrupted
object pathnames, so existing hard links are never rewritten in place.

GC uses recorded project roots, pins, leases, a store coordination lock, and a
30-day grace period. Preview collection before removing retention roots. Live
or uncertain owners are retained. A process killed inside the short lock-publication
guard can leave a guard requiring manual recovery after all zyrk processes stop;
zyrk fails closed instead of guessing which process owns it.

### Export an application

Declare runtime files explicitly and select a direct Node entry:

```bash
zyrk deploy --out ./dist-runtime --omit=dev --files dist --entry dist/server.js
node ./dist-runtime/dist/server.js
```

The exporter validates that links stay inside the output and excludes the host
store. Generic export supports shared production graphs and relocatable private
JavaScript outputs, including selected patches and generated files. Workspace-root exports include live production members, peer contexts, cycles
and assets. A restricted Linux x64 ELF64 N-API copy recipe supports dependency-free
addons using `napi_create_int32` and `napi_set_named_property` with matching
Node/ABI/build profiles. Native bytes are copied unchanged after loader validation.
Other native formats/API imports, external libraries, loader paths, host-path-dependent
outputs and arbitrary shell startup adapters remain unsupported. Exports validate active generation/profile metadata and reject
credentials or escaping links. Structural validation does not prove application health. Run an
application smoke test from the exported directory with host-store access removed.

`zyrk docker init` requires a supported Node image pinned by SHA-256, a local CLI
tarball pinned by SHA-512, runtime files, and an entry. It generates reviewable
`Dockerfile`, `.dockerignore`, `zyrk-docker.json`, and `ZYRK_DOCKER.md`. Builds fetch
with an optional BuildKit npmrc secret, then install and export without networking.
`zyrk docker build --tag app:local` and `zyrk docker run --tag app:local` require a
reachable Docker daemon. Generated configuration has fixture coverage. The opt-in
`node scripts/docker-smoke.mjs` gate exercises a pinned image and a network-free
runtime. A Linux daemon run passed cold/warm builds, imports and asset access
without host mounts. Broad framework compatibility still requires application-specific checks.

Native commands that support `--json` return a versioned result envelope.
`dlx` and `create` reject that option because the tool owns stdout. Delegated
commands preserve npm's own output format.

## Storage, isolation, and trust

On Linux, the default store is:

```text
${XDG_DATA_HOME:-$HOME/.local/share}/zyrk/store/v1
```

Set `ZYRK_STORE_DIR` deliberately to choose another store location. The store
must satisfy ownership and permission checks. Linux local filesystems are the
initial target; platform and framework support remain gated on their own tests.

The design separates three things:

- **Verified source:** archive integrity is checked before extraction and source
  publication. Extraction rejects unsafe paths and links and normalizes modes.
- **Dependency context:** a package instance records its selected dependency
  wiring, so incompatible versions and peer contexts are not merged.
- **Mutable work:** approved builds, patches, and runtime-writable packages use
  independent private project generations. Writable outputs do not alter shared source.

Read-only modes help prevent accidental writes; they are not a security boundary
against code running as the same OS user. Shared stores should be used only by
mutually trusted processes. Do not share them across unrelated CI trust domains.

Archive expansion, metadata sizes, resolution growth, fetch totals, and operation
deadlines are bounded. These limits defend against accidental and hostile
resource exhaustion; they do not make executed dependencies trustworthy.
Security reports belong in the private reporting channel described in
[SECURITY.md](SECURITY.md).

## Global installs and npm delegation

zyrk never installs packages globally and never forwards a global-install
request to npm:

```bash
zyrk install --global <package>
# ZYRK_GLOBAL_INSTALL_UNSUPPORTED
```

Use npm directly when you want a global package. Installing the zyrk executable
with npm is separate from asking zyrk to install another package globally.

### Update zyrk itself

```bash
zyrk self-update           # install the latest GitHub release
zyrk self-update --check   # report whether an update is available
zyrk self-update --version vX.Y.Z --force
```

`self-update` downloads the release tarball and its published SHA-256 file
from GitHub releases over HTTPS, verifies the digest, and installs only that
tarball with `npm install --global` — the same mechanism as `install.sh`. It
is the one deliberate exception to the rule above because it updates zyrk
itself, never another package; it does not touch any project, lockfile, or
store, and it refuses to run from a source checkout (update a checkout with
git). `--force` reinstalls the same version and is required to pin an older
release. `--json` returns the current and latest versions and the outcome.

Registry write and account operations use your npm installation. zyrk prints a
disclosure, inherits stdio, and returns the child status. npm uses its own
registry configuration and authentication:

```bash
zyrk publish --tag beta
zyrk pack --ignore-scripts
```

npm options may come before or after the command: zyrk forwards every
non-zyrk token verbatim, so protective flags such as `--dry-run` always
reach npm. A bare value before the command that cannot be the command
itself fails before npm launches — use the `--flag=value` form or place
the command first. npm may run package lifecycle scripts according to its
own options and configuration.

## Develop and contribute

```bash
curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh  # bootstrap the CLI, once per machine
zyrk install --frozen-lockfile
zyrk run setup:hooks
zyrk run typecheck
zyrk run test
zyrk run check
zyrk run format:check
zyrk run format
```

On Windows PowerShell, bootstrap with `install.ps1`; npm carries legacy `0.8.9`
only. Linux and macOS development, CI, and release verification use zyrk to
install the repository's dependencies. The Windows contract job continues to use
npm while native Windows filesystem and link behavior is being validated. npm is
also used to publish the package; that is a registry operation, not a project
dependency install. Vercel deployments should set the install command to
the commands in [web/vercel.json](web/vercel.json) and set the Vercel project
root directory to `web/`. The included site installs project dependencies with
zyrk after bootstrapping the CLI via `install.sh`.

The commit hook runs the full check gate, increments the version in
`package.json`, `package-lock.json`, and `VERSION`, and creates a matching version
tag after the commit. Keep changes focused and never bypass the hooks.

CI checks pushed commits and pull requests (including the `web/` typecheck,
lint, and build job). The [GitHub release workflow](.github/workflows/release.yml)
runs when a version tag is pushed, verifies formatting, typecheck, build, tests,
and the tag/version match in a read-only build job, then publishes the tarball
and SHA-256 checksum in a separate publish job. The
[npm publishing action](.github/workflows/npm-publish.yml) is manual
`workflow_dispatch` only for release backfills while npm publishing is
unavailable. [Dependabot](.github/dependabot.yml) and a scheduled advisory
check (`.github/workflows/security.yml`, auditing `.` and `web`) supplement CI;
an unavailable advisory service fails separately from a clean result.

The contributor guide is [AGENTS.md](AGENTS.md). Bug reports and reproducible
compatibility cases belong in
[GitHub issues](https://github.com/kingjethro999/zyrk/issues).

## Additional behavior and compatibility notes

Root `package.json` dependency overrides support exact specifications, nested and
version-qualified selectors, self rules (`.`), and `$direct` references. Direct
dependency overrides must match the declared specification. Workspace member
overrides are ignored, matching npm root-only policy. Override rule order is
recorded in the manifest fingerprint; frozen installs reject policy drift.

`zyrk help` and `zyrk --help` both show help successfully. Installs report
preparation, verified source counts, realization, approved builds, and project
linking on stderr. Interactive terminals show the stages as a calm, multi-line
sequence, followed by a success footer; package downloads show received bytes,
and a checkmark lists each unique package/version linked after the project
transaction commits. Both `zyrk add prettier` and `zyrk install prettier` show
these details. Redirected output uses plain progress messages, with frequent
source and download updates limited to once per second. Stage changes and
completion flush the latest counts, including when an install fails.
Intentionally unbuilt installs use an attention footer and state which review
action is needed. Source counters
distinguish verified reuse from newly downloaded sources. Source counts differ
from dependency contexts when peers split a package. `--json` disables progress.
Other native commands use the same terminal language: successful summaries get
a checkmark, structured inspection output is rendered readably, and actionable
errors show their stable code and remedy together. `NO_COLOR=1` or `TERM=dumb`
disables color; redirected output and `--json` remain plain and script-friendly.

Install resolution has a five-minute deadline, registry requests (including
archive downloads) have a fifteen-minute deadline, a complete fetch operation
has a fifteen-minute deadline, and each archive extraction has a two-minute
deadline. On a slow or unreliable connection, increase the request and complete
fetch deadlines together. For example, this gives a single request up to 30
minutes and the entire fetch phase up to 45 minutes:

```bash
ZYRK_REQUEST_TIMEOUT_MS=1800000 ZYRK_FETCH_TIMEOUT_MS=2700000 zyrk install
```

To keep the settings for future commands in the current shell, use
`export ZYRK_REQUEST_TIMEOUT_MS=1800000` and
`export ZYRK_FETCH_TIMEOUT_MS=2700000`. Both values are milliseconds.
Resolution and extraction timeouts accept `1` to `900000` (15 minutes); request
and whole-fetch timeouts accept `1` to `3600000` (60 minutes). For a very slow
connection, the largest supported combination is:

```bash
ZYRK_REQUEST_TIMEOUT_MS=3600000 ZYRK_FETCH_TIMEOUT_MS=3600000 zyrk install
```

These are finite deadlines; graph, archive-entry, and byte limits still apply.

Platform gates run the complete check on Ubuntu and macOS/Node 24 and a
Windows CLI/artifact contract suite, including paths with spaces and Unicode.
Windows shared-store installation remains blocked until ACL isolation is
implemented and verified. See [compatibility gates](docs/compatibility-gates.md)
for the exact scope; passing portable-lock fixtures is separate from OS support.

The opt-in [framework smoke gate](docs/framework-smoke.md) has a recorded lock
and runs real pinned React, Vite, Vitest, and Tailwind builds and HTTP asset
checks. It uses native zyrk installation with default deny policy. Recorded
results describe the exact tested versions and platform, without a universal
framework or cold-install performance claim.

### Inspection output

Interactive `doctor`, store status/verification, and collection commands use
command-specific summaries. A failed doctor result is marked as a failure;
an unavailable audit result is attention, never a clean audit. Store collection
previews distinguish eligible, retained, removed, and grace-period entries and
keep physical reclamation explicitly unavailable when it cannot be measured.
Redirected output and `--json` preserve their existing data contracts.

### Shell completion

Generate static command and global-option completions without loading a project,
executing package scripts, or making network requests:

```bash
zyrk completion bash > zyrk-completion.bash
source ./zyrk-completion.bash
zyrk completion zsh > _zyrk
zyrk completion fish > zyrk.fish
```

For Zsh, place `_zyrk` in a directory on `fpath` and run `compinit`. For Fish,
place `zyrk.fish` in your user completion directory. Completion intentionally
covers built-in commands and global options; it does not guess package names or
execute scripts to discover candidates. `--json` returns the generated script as
data. Unknown commands offer a suggestion only when one close match exists;
Zyrk never runs the suggested command automatically.

### Revoke an exact build approval

Read the exact source identity using `zyrk approve-builds`, then revoke future
build permission without fetching or executing package code:

```bash
zyrk approve-builds --revoke src1_<40-hex-source-digest>
```

This records `deniedBuilds` in the workspace-root `zyrk-workspace.json`, removes
the matching portable grant, and overrides both manifest grants and old local
session grants. Commit that policy with the project. Revocation does not undo
previously executed code or remove existing build output; a subsequent install
skips the denied build and reports intentionally-unbuilt readiness. To trust the
source again, deliberately remove its exact denial from the reviewed workspace
policy before granting approval. Mandatory user denies still take precedence.

The native `/docs` guide provides a local section search, keyboard-accessible
section links, previous/next navigation, and code-copy controls with success or
failure announcements. Search covers the published quick guide's commands,
concepts, compatibility, script trust, and troubleshooting index. It makes no
external search requests; the detailed repository Markdown remains linked as
source material. All section links and readable examples remain available
without JavaScript.

## Naming and local state

The project was renamed from snpm to **zyrk**. The shared-store philosophy,
version isolation, mutation policy, and security requirements remain the same.
Current CLI/configuration uses `zyrk` / `ZYRK`, and lock metadata uses the `zyrk`
namespace. Pre-rename stores and lock metadata are not migrated automatically.
Keep existing data until an explicit migration is supported.

## License

[MIT](LICENSE). If you want to support development,
[sponsor the maintainer](https://github.com/sponsors/kingjethro999).

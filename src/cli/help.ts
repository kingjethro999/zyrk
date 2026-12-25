/** CLI command catalog and focused help text (SPEC 15). */
import { delegatedHelpLines } from "./npm-delegate.ts";

export const CLI_JSON_SCHEMA_VERSION = 1;

/** Spec-defined dependency commands (SPEC 15.1-15.2, fetch, docker). */
export const NATIVE_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["install, i", "Install the locked or newly resolved graph."],
  ["fetch", "Fetch and verify a locked source closure."],
  ["add", "Add dependencies transactionally."],
  ["remove", "Remove direct dependencies and refresh the closure."],
  ["update", "Update within allowed ranges."],
  ["outdated", "Report outdated direct dependencies."],
  ["dedupe", "Collapse duplicate versions within declared ranges."],
  ["run", "Run a project script with local binary paths."],
  ["exec", "Run an installed executable (never fetches)."],
  ["dlx", "Explicitly fetch and run a temporary tool environment."],
  ["create", "Scaffold from a create-* starter package."],
  ["next", "Explicitly configure Next Turbopack: next --turbopack."],
  ["list, why", "Show the installed graph / why a dependency is selected."],
  ["licenses", "Report declared licenses of installed packages."],
  ["workspaces", "List discovered workspace packages and local dependencies."],
  ["doctor", "Diagnose filesystem, links, policy, install-state issues."],
  ["approve-builds, rebuild", "Review script permissions / rebuild."],
  ["audit", "Report vulnerabilities under the configured privacy policy."],
  ["patch, patch-commit", "Create a private edit area / emit a patch."],
  ["store", "Inspect, verify, collect, and retain the store."],
  ["projects", "List registrations / drop a retention root."],
  ["repair", "Reconstruct the project from verified locked inputs."],
  ["import", "Convert supported npm lock information."],
  ["deploy", "Create self-contained production output."],
  ["docker", "Generate, build, and start the Docker setup."],
  ["self-update", "Update the zyrk executable itself from GitHub releases."],
  ["completion", "Generate static Bash, Zsh, or Fish completions."],
];

export const KNOWN_COMMANDS = new Set<string>();
for (const [names] of NATIVE_COMMANDS) {
  for (const name of names.split(", ")) KNOWN_COMMANDS.add(name);
}

/** Commands with a real implementation behind runCli. */
export const IMPLEMENTED_COMMANDS = new Set([
  "dlx",
  "create",
  "next",
  "install",
  "i",
  "add",
  "remove",
  "update",
  "outdated",
  "dedupe",
  "import",
  "run",
  "exec",
  "list",
  "why",
  "licenses",
  "workspaces",
  "doctor",
  "repair",
  "store",
  "projects",
  "fetch",
  "audit",
  "approve-builds",
  "rebuild",
  "patch",
  "patch-commit",
  "deploy",
  "docker",
  "self-update",
  "completion",
]);

export function helpText(version: string): string {
  const lines = [
    `zyrk v${version} — one verified store per user, shared across projects through links.`,
    "",
    "Usage: zyrk <command> [args] [--json]",
    "       zyrk <script> [args]  (shortcut for zyrk run <script> [args])",
    "",
    "Dependency commands:",
  ];
  for (const [names, description] of NATIVE_COMMANDS) {
    const done = names
      .split(", ")
      .some((name) => IMPLEMENTED_COMMANDS.has(name));
    lines.push(
      `  ${names.padEnd(24, " ")}${description}${done ? "" : " (not implemented yet)"}`,
    );
  }
  lines.push("", "Registry publishing and account commands (via your npm):");
  lines.push(...delegatedHelpLines());
  lines.push(
    "",
    "Install timeouts: ZYRK_RESOLVE_TIMEOUT_MS and ZYRK_EXTRACT_TIMEOUT_MS (1..900000 ms); ZYRK_REQUEST_TIMEOUT_MS (1..3600000 ms); ZYRK_FETCH_TIMEOUT_MS (1..3600000 ms).",
    "zyrk never installs packages globally and never runs npm to do it.",
    "Need a global package? Run npm directly: npm install --global <package-spec>",
  );
  return `${lines.join("\n")}\n`;
}

const COMMAND_HELP: Readonly<Record<string, string>> = {
  completion: `Usage: zyrk completion <bash|zsh|fish>

Print a static completion script. No network, package code, or project discovery runs.
Load the output using your shell's completion setup. JSON mode returns the script as data.

Example: zyrk completion bash > zyrk-completion.bash`,
  install: `Usage: zyrk install [package[@version] ...] [options]

Install the project graph, or add the supplied packages. A portable package-lock.json records selections; the user store path stays machine-local.

Options:
  --frozen-lockfile  Fail if the lock does not match the project
  --offline          Use verified local sources only
  --ignore-scripts   Skip dependency lifecycle scripts
  --lockfile-only    Write selections without linking dependencies
  --plan             Preview dependency changes without writing files
  --omit=dev         Omit development dependencies
  -D, --save-dev     Save added packages as development dependencies
  -E, --save-exact   Save exact versions when adding packages
  --registry=URL     Use the selected registry for this operation

Examples:
  zyrk install
  zyrk install --frozen-lockfile
  zyrk install prettier -D
  zyrk install --plan

Set "zyrk": { "minimumReleaseAge": "3d" } in the root package.json to keep newer releases out of dependency selection.
Set "zyrk": { "peerDependencyRules": { "allowedVersions": { "eslint-plugin-react>eslint": "10" } } } to waive expected peer mismatches (also supports allowAny and ignoreMissing).`,
  i: `Usage: zyrk i [package[@version] ...] [options]

Alias for zyrk install. See zyrk install --help for supported options and examples.`,
  add: `Usage: zyrk add <package[@version] ...> [options]

Add packages and install the updated project graph.

Options:
  -D, --save-dev       Save as development dependencies
  -O, --save-optional  Save as optional dependencies
  -E, --save-exact     Save exact versions
  --ignore-scripts     Skip dependency lifecycle scripts
  --lockfile-only      Update the lock without linking dependencies
  --plan               Preview changes without writing files

Example: zyrk add prettier -D`,
  remove: `Usage: zyrk remove <package ...> [--ignore-scripts] [--lockfile-only]

Remove direct dependencies and install the resulting graph.

Options:
  --ignore-scripts   Skip dependency lifecycle scripts
  --lockfile-only    Update the lock without linking dependencies
  --plan             Preview changes without writing files

Example: zyrk remove prettier`,
  update: `Usage: zyrk update [package ...] [options]

Update selected packages, or all direct dependencies when no package is named.

Options:
  --latest           Select the latest versions, ignoring declared ranges
  -E, --save-exact   Save exact versions
  --ignore-scripts   Skip dependency lifecycle scripts
  --lockfile-only    Update the lock without linking dependencies
  --plan             Preview changes without writing files

Example: zyrk update typescript
       zyrk update --plan`,
  outdated: `Usage: zyrk outdated [--workspace <name-or-path> | --filter <pattern> | --recursive] [--exit-code] [--json]

Report direct dependencies that have newer wanted or latest versions available.

Options:
  --exit-code        Exit with code 1 when outdated dependencies are found
  --json             Emit machine-readable JSON output

Examples:
  zyrk outdated
  zyrk outdated --filter "@ws/*" --exit-code`,
  dedupe: `Usage: zyrk dedupe [--check] [--plan] [--ignore-scripts] [--lockfile-only] [--offline]

Re-resolve dependencies within declared ranges to collapse duplicate versions without editing package.json.

Options:
  --check            Exit with code 1 if duplicates can be collapsed (no writes)
  --plan             Preview node counts without writing files
  --ignore-scripts   Skip dependency lifecycle scripts
  --lockfile-only    Update the lock without linking dependencies
  --offline          Use verified local sources only

Examples:
  zyrk dedupe --check
  zyrk dedupe`,
  import: `Usage: zyrk import --from npm [--ignore-scripts] [--lockfile-only]

Import supported selections from package-lock.json and install the graph.

Example: zyrk import --from npm`,
  run: `Usage: zyrk run [--workspace <name-or-path> | --filter <pattern> | --filter-prod <pattern> | --recursive] [options] <script> [-- <args...>]
       zyrk <script> [args...]

Run a declared package script with local executable paths. The script runs in its package directory.
Filters support exact names/paths, globs (e.g. @ws/*), directory selectors ({packages/*}), dependency closures (app...), dependent closures (...core), exclude-self (^), git change selectors ([origin/main]), and negation (!legacy).

Workspace scheduling options:
  --parallel                 Run selected workspaces in parallel (topological order by default)
  -j, --workspace-concurrency <n>
                             Maximum concurrent workspace tasks
  --no-topological           Ignore local dependency order when scheduling
  --if-present               Skip workspaces that do not declare the script
  --no-bail                  Continue running independent workspaces after a failure
  --aggregate-output         Buffer each workspace's output until it finishes
  --dry-run                  Print the execution waves without running scripts

Examples:
  zyrk run build
  zyrk dev
  zyrk run --workspace web dev
  zyrk run --filter "@ws/*" --parallel --aggregate-output test
  zyrk run --filter "app..." -j 4 --if-present build`,
  exec: `Usage: zyrk exec [--workspace <name-or-path> | --filter <pattern> | --filter-prod <pattern> | --recursive] [options] <executable> [args...]

Run an executable already installed in the project. This command never fetches packages.
Supports the same workspace scheduling options as zyrk run (--parallel, -j, --no-topological, --no-bail, --aggregate-output, --dry-run).

Example: zyrk exec tsc --noEmit`,
  list: `Usage: zyrk list [--workspace <name-or-path> | --filter <pattern> | --recursive] [--json]

Show the installed project dependency graph. Use --json for machine-readable output.`,
  why: `Usage: zyrk why [--workspace <name-or-path> | --filter <pattern> | --recursive] <package> [--json]

Show the selected installed instances for a package. Use --json for machine-readable output.`,
  licenses: `Usage: zyrk licenses [--workspace <name-or-path> | --filter <pattern> | --recursive] [--json]

Group installed packages by the license their package.json declares, reading verified local sources without network access. Packages declaring none are listed as UNKNOWN. License texts are not inspected.

Examples:
  zyrk licenses
  zyrk licenses --json`,
  workspaces: `Usage: zyrk workspaces [list] [--json]

List discovered workspace packages with version, relative path, local workspace dependencies, and script count.

Examples:
  zyrk workspaces list
  zyrk workspaces --json`,
  doctor: `Usage: zyrk doctor [--workspace <name-or-path> | --filter <pattern> | --recursive] [--json]

Read-only diagnostics for project files, installed links, policy, and installation state.`,
  fetch: `Usage: zyrk fetch --frozen-lockfile [--offline]

Fetch and verify the locked source closure without linking project dependencies.

Example: zyrk fetch --frozen-lockfile --offline`,
  audit: `Usage: zyrk audit [--audit-level <severity>] [--offline]

Report advisories using the configured privacy policy. Severity is info, low, moderate, high, or critical.

Example: zyrk audit --audit-level high`,
  repair: `Usage: zyrk repair [--offline]

Reconstruct project links from verified sources selected by the existing lockfile.`,
  "approve-builds": `Usage: zyrk approve-builds [package ... | --all | --revoke <source-id...>]

Review exact source identities, lifecycle commands, and current policy decisions without running package code. Selected approvals persist to zyrk-workspace.json; user and project denies take precedence. Approved scripts are not sandboxed.
Use --revoke with exact source IDs to deny future builds, including legacy local grants. This does not undo package code that has already run.

Example: zyrk approve-builds`,
  rebuild: `Usage: zyrk rebuild [--offline]

Run previously approved dependency builds for the complete locked project graph.`,
  next: `Usage: zyrk next --turbopack

Explicitly configure the supported Next.js Turbopack adapter. The command preserves the existing configuration and writes a backup.

Example: zyrk next --turbopack`,
  dlx: `Usage: zyrk dlx <package[@version]> [args...]

Fetch a temporary tool environment and run its executable. Tool arguments after the package are passed to that executable.

Example: zyrk dlx vite --help`,
  create: `Usage: zyrk create <initializer[@version]> [args...]

Run a supported project initializer. Next.js scaffolds install dependencies with Zyrk; initializer arguments are passed through.

Example: zyrk create next-app web`,
  patch: `Usage: zyrk patch <package>

Create a private editing area for a selected installed package source.

Example: zyrk patch left-pad`,
  "patch-commit": `Usage: zyrk patch-commit <package>

Validate edits in a private package editing area and record the project patch.

Example: zyrk patch-commit left-pad`,
  store: `Usage: zyrk store <action>

Actions:
  path                 Print the configured store path
  status               Show store initialization and counts
  verify --full        Verify stored objects and realizations
  gc [--dry-run]       Collect eligible unreferenced data
  pin <project>        Retain a project closure
  unpin <pin-id>       Remove a retention pin

Use zyrk store gc --dry-run to preview collection.`,
  projects: `Usage: zyrk projects <list | forget> [project-id]

List registered projects or explicitly drop a retention root.

Examples:
  zyrk projects list
  zyrk projects forget <project-id>`,
  deploy: `Usage: zyrk deploy --out <new-directory> [options]

Create a self-contained production output from an installed, verified project. The output directory's parent must already exist and the output directory must be new.

Options:
  --omit=dev         Omit development dependencies
  --files <path>     Include a runtime file (repeatable), or declare package.json files
  --entry <path>     Select the direct Node entry point

Example: zyrk deploy --out release --files dist --entry dist/server.js`,
  "self-update": `Usage: zyrk self-update [--check] [--force] [--version <vX.Y.Z>|--version=<vX.Y.Z>]

Update the zyrk executable itself to the latest GitHub release: download the release tarball, verify its published SHA-256, then install it with npm --global (the same mechanism as install.sh). No other package is installed globally, and no project, store, or lockfile is touched. --check only reports whether an update is available. --force reinstalls the same version or permits a pinned downgrade.

Example: zyrk self-update
        zyrk self-update --check --json`,
  docker: `Usage: zyrk docker <init | build | run> [options]

Generate a pinned Docker setup, build its image, or run it locally.

Examples:
  zyrk docker init --help
  zyrk docker build --tag app:local
  zyrk docker run --tag app:local`,
};

function commandHelpText(command: string): string | undefined {
  const help = COMMAND_HELP[command];
  return help === undefined ? undefined : `${help}\n`;
}

export function requestedCommandHelp(
  command: string,
  args: readonly string[],
): string | undefined {
  if (
    command === "docker" &&
    args[1] !== undefined &&
    ["-h", "--help"].includes(args[1])
  ) {
    const action = args[0];
    if (action === "init")
      return `Usage: zyrk docker init --node-image <image@sha256:digest> --cli-artifact <path> --cli-sha512 <digest> [options]\n\nGenerate reviewable Docker setup files. The pinned Node image and Zyrk CLI artifact are required.\n\nOptions: --build-script <script> --entry <file> --files <file>... --port <1..65535>\n`;
    if (action === "build")
      return `Usage: zyrk docker build --tag <local-image>\n\nBuild the generated Dockerfile with the explicit local image tag.\n`;
    if (action === "run")
      return `Usage: zyrk docker run --tag <local-image> [--port <host-port>]\n\nRun the generated application container and publish its configured port.\n`;
  }
  if (
    command === "store" &&
    args[1] !== undefined &&
    ["-h", "--help"].includes(args[1])
  )
    return commandHelpText("store");
  if (
    command === "projects" &&
    args[1] !== undefined &&
    ["-h", "--help"].includes(args[1])
  )
    return commandHelpText("projects");
  if (args[0] !== "--help" && args[0] !== "-h") return undefined;
  return commandHelpText(command);
}

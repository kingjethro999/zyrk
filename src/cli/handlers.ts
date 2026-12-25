/** Imperative command execution handlers behind runCli. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runDedupeCommand } from "../commands/dedupe.ts";
import {
  runDependencyCommand,
  type DependencyCommand,
} from "../commands/dependencies.ts";
import { runDeployCommand } from "../commands/deploy.ts";
import { runMaintenanceCommand } from "../commands/maintenance.ts";
import { runNextCommand } from "../commands/next.ts";
import { runOutdatedCommand } from "../commands/outdated.ts";
import { runPatchCommand } from "../commands/patch.ts";
import { runProjectCommand } from "../commands/project.ts";
import {
  fetchReleaseBytes,
  resolveLatestReleaseTag,
  runSelfUpdateCommand,
  type SelfUpdateDeps,
  type SelfUpdateResult,
} from "../commands/self-update.ts";
import { runStoreCommand } from "../commands/store.ts";
import { findProjectBoundary, resolveStoreRoot } from "../config/paths.ts";
import { runCreate, starterSpecFor } from "../dlx/create.ts";
import { runDlx } from "../dlx/run.ts";
import { ZyrkError, toZyrkError } from "../errors.ts";
import type { RegistryClient } from "../fetch/registry.ts";
import { renderPlanSummary } from "../install/plan.ts";
import {
  revokeBuildApprovals,
  type BuildCandidate,
  type BuildReview,
} from "../install/private.ts";
import { installRegistry } from "../install/registry.ts";
import { installProject, type InstallOptions } from "../install/run.ts";
import {
  discoverWorkspaces,
  findWorkspaceRoot,
  planWorkspaceDependencies,
} from "../install/workspaces.ts";
import { sanitizeDiagnostic } from "../log.ts";
import { Store } from "../store/layout.ts";
import { isPlainObject } from "../util/common.ts";
import { superviseChild } from "../util/proc.ts";
import {
  promptForBuildApproval,
  renderBuildReviews,
} from "./build-approval.ts";
import { completionScript } from "./completion.ts";
import { CLI_JSON_SCHEMA_VERSION, KNOWN_COMMANDS } from "./help.ts";
import { DELEGATED_COMMAND_NAMES } from "./npm-delegate.ts";
import { type CliOutput, fail, installCompletion, ok } from "./output.ts";
import type { ParsedArgs } from "./parse.ts";
import { createInstallProgress } from "./progress.ts";
import {
  createPalette,
  renderCommandOutput,
  renderInstallWarnings,
  renderTable,
} from "./terminal.ts";

export type ToolEnvironment = {
  store: Store;
  registry: RegistryClient;
};

export type RunCliOptions = {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadStream;
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  readVersion?: () => string;
  cwd?: string;
  tools?: () => Promise<ToolEnvironment>;
  /** Partial self-update seams for tests; production uses GitHub releases. */
  selfUpdate?: Partial<SelfUpdateDeps>;
};

export type EmitFn = (result: CliOutput) => number;

export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/** A source checkout ships src/cli/main.ts; published packages ship dist only. */
function isSourceCheckout(): boolean {
  return existsSync(path.join(packageRoot(), "src", "cli", "main.ts"));
}

async function defaultTools(
  env: NodeJS.ProcessEnv,
  version: string,
  cwd: string = process.cwd(),
): Promise<ToolEnvironment> {
  const registry = await installRegistry({ cwd, env, version });
  const store = await Store.open({
    root: resolveStoreRoot({ env }).root,
    create: true,
  });
  return { store, registry };
}

export function handleCompletion(
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): number {
  try {
    if (parsed.commandArgs.length !== 1)
      throw new ZyrkError(
        "ZYRK_USAGE",
        "Select exactly one completion shell.",
        { remedy: "Use zyrk completion bash, zsh, or fish." },
      );
    const shell = parsed.commandArgs[0]!;
    const script = completionScript(shell, [
      ...KNOWN_COMMANDS,
      ...DELEGATED_COMMAND_NAMES,
    ]);
    // Generated shell code must never receive TTY decoration.
    options.stdout.write(
      parsed.json
        ? `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", shell, script })}\n`
        : script,
    );
    return 0;
  } catch (error) {
    return emit(
      fail(toZyrkError(error, "Cannot generate shell completion."), parsed),
    );
  }
}

export async function handleRevokeApprovals(
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number> {
  try {
    const boundary = await findProjectBoundary(options.cwd ?? process.cwd());
    if (!boundary)
      throw new ZyrkError(
        "ZYRK_MANIFEST_INVALID",
        "Cannot find the project for approval revocation.",
        {
          remedy:
            "Run this command from the project or workspace whose policy you intend to change.",
        },
      );
    const project = (await findWorkspaceRoot(boundary)) ?? boundary;
    const result = await revokeBuildApprovals(
      project,
      parsed.commandArgs.slice(1),
    );
    return emit({
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", ...result })}\n`
        : `Denied ${result.revoked.length} exact sources for future dependency builds in zyrk-workspace.json. Previously executed code and build output are not undone.\n`,
      stderr: "",
    });
  } catch (error) {
    return emit(
      fail(toZyrkError(error, "Cannot revoke build approvals."), parsed),
    );
  }
}

export async function handleMaintenanceLike(
  command: string,
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  try {
    const cwd = options.cwd ?? process.cwd();
    if (command === "deploy" || command === "docker")
      return await runDeployCommand({
        command,
        args: parsed.commandArgs,
        cwd,
        env: options.env,
        stdout: options.stdout,
        stderr: options.stderr,
        json: parsed.json,
      });
    const tools = options.tools
      ? await options.tools()
      : await defaultTools(options.env, version, cwd);
    let result: unknown;
    if (command === "patch" || command === "patch-commit")
      result = await runPatchCommand({
        command,
        args: parsed.commandArgs,
        cwd,
        store: tools.store,
      });
    else if (command === "approve-builds") {
      if (
        parsed.commandArgs.some((v) => v.startsWith("-") && v !== "--all") ||
        (parsed.commandArgs.includes("--all") &&
          parsed.commandArgs.length !== 1)
      )
        throw new ZyrkError(
          "ZYRK_USAGE",
          parsed.commandArgs.includes("--all") &&
            parsed.commandArgs.length !== 1
            ? "Cannot combine --all with package names or duplicate flags."
            : "Unsupported build approval option.",
          {
            remedy:
              "Use approve-builds to review; approve-builds <name...> or --all explicitly trusts reviewed source code.",
          },
        );
      const selected = parsed.commandArgs.includes("--all")
        ? ["*"]
        : parsed.commandArgs;
      result = await installProject({
        ...tools,
        projectDir: cwd,
        env: options.env,
        reviewBuilds: true,
        ...(selected.length ? { approveBuilds: selected } : {}),
      });
    } else if (command === "rebuild") {
      if (parsed.commandArgs.some((v) => v !== "--offline"))
        throw new ZyrkError(
          "ZYRK_USAGE",
          "Rebuild operates on the complete approved project graph.",
          { remedy: "Use zyrk rebuild [--offline]; review approvals first." },
        );
      result = await installProject({
        ...tools,
        projectDir: cwd,
        env: options.env,
        frozen: true,
        rebuild: true,
        offline: parsed.commandArgs.includes("--offline"),
      });
    } else if (command === "repair") {
      if (parsed.commandArgs.some((arg) => arg !== "--offline"))
        throw new ZyrkError("ZYRK_USAGE", "Repair accepts only --offline.", {
          remedy:
            "Use zyrk repair to rebuild verified instances selected by the lock.",
        });
      result = await installProject({
        ...tools,
        projectDir: cwd,
        env: options.env,
        frozen: true,
        repair: true,
        offline: parsed.commandArgs.includes("--offline"),
      });
    } else
      result = await runMaintenanceCommand({
        command: command as "fetch" | "audit",
        env: options.env,
        args: parsed.commandArgs,
        projectDir: cwd,
        ...tools,
      });
    const payload = (
      command === "audit" ? sanitizeDiagnostic(result) : result
    ) as Record<string, unknown>;
    if (Array.isArray(payload.builds))
      payload.builds = sanitizeDiagnostic(payload.builds);
    if (Array.isArray(payload.buildReviews))
      payload.buildReviews = sanitizeDiagnostic(payload.buildReviews);
    const exitCode =
      payload.status === "unavailable" || payload.thresholdExceeded === true
        ? 1
        : 0;
    if (parsed.json)
      return emit({
        exitCode,
        stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, ...payload, status: payload.status ?? "ok" })}\n`,
        stderr: "",
      });
    if (command === "approve-builds") {
      const reviews = (payload.buildReviews ?? []) as BuildReview[];
      return emit({
        exitCode,
        stdout: renderBuildReviews(reviews),
        stderr: "",
      });
    }
    return emit({
      exitCode,
      stdout: `${JSON.stringify(payload)}\n`,
      stderr: "",
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, `zyrk ${command} failed.`), parsed));
  }
}

export async function handleNext(
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number> {
  try {
    const result = await runNextCommand({
      args: parsed.commandArgs,
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
    });
    return emit({
      exitCode: 0,
      stdout: parsed.json
        ? JSON.stringify({
            schemaVersion: CLI_JSON_SCHEMA_VERSION,
            command: "next",
            status: "ok",
            ...result,
          }) + "\n"
        : `${result.changed ? "Configured" : "Already configured"} Next Turbopack with the project's strict root and the installed external shared realizations. Experimental additional roots require Next.js 16.4+. Backup: ${result.backup}.\n`,
      stderr: "",
    });
  } catch (error) {
    return emit(
      fail(toZyrkError(error, "Next Turbopack configuration failed."), parsed),
    );
  }
}

export async function handleSelfUpdate(
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  try {
    const deps: SelfUpdateDeps = {
      currentVersion: version,
      runningFromSource: isSourceCheckout(),
      resolveLatestTag: () => resolveLatestReleaseTag(),
      fetchBytes: (url, maxBytes) => fetchReleaseBytes(url, maxBytes),
      installGlobal: async (tarballPath) => {
        options.stderr.write(
          "zyrk: updating the zyrk executable itself via npm (the install.sh mechanism); no other package is installed globally.\n",
        );
        try {
          return (
            await superviseChild("npm", ["install", "--global", tarballPath], {
              env: options.env,
            })
          ).exitCode;
        } catch (error) {
          throw new ZyrkError(
            "ZYRK_NPM_UNAVAILABLE",
            "zyrk self-update could not launch npm to install the new release.",
            {
              remedy:
                "Install Node.js with npm on PATH, or run install.sh manually.",
              cause: error,
            },
          );
        }
      },
      ...options.selfUpdate,
    };
    const result: SelfUpdateResult = await runSelfUpdateCommand({
      args: parsed.commandArgs,
      deps,
    });
    const summary =
      result.status === "current"
        ? `zyrk ${result.currentVersion} is up to date (latest ${result.latestVersion}).\n`
        : result.status === "update-available"
          ? `Update available: zyrk ${result.currentVersion} -> ${result.latestVersion}. Run zyrk self-update to apply it.\n`
          : result.status === "reinstalled"
            ? `Reinstalled zyrk ${result.latestVersion}.\n`
            : `Updated zyrk ${result.currentVersion} -> ${result.latestVersion}.\n`;
    return emit({
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, command: "self-update", ...result })}\n`
        : summary,
      stderr: "",
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, "zyrk self-update failed."), parsed));
  }
}

export async function handleInstall(
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  const progress = createInstallProgress(options.stderr, parsed.json, {
    color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
  });
  try {
    if (
      parsed.commandArgs.includes("--help") ||
      parsed.commandArgs.includes("-h")
    ) {
      return emit(
        ok(
          "Usage: zyrk install [package[@version] ...] [-D] [--save-exact] [--frozen-lockfile] [--offline] [--ignore-scripts] [--lockfile-only] [--plan] [--omit=dev] [--registry=https://registry.npmjs.org/] [--json]\n",
          parsed,
        ),
      );
    }
    const specs: string[] = [];
    const flags: Partial<InstallOptions> = {};
    let registryUrl: string | undefined;
    for (const token of parsed.commandArgs) {
      if (token === "--frozen-lockfile") flags.frozen = true;
      else if (token === "--offline") flags.offline = true;
      else if (token === "--ignore-scripts") flags.ignoreScripts = true;
      else if (token === "--lockfile-only") flags.lockfileOnly = true;
      else if (token === "--plan") flags.plan = true;
      else if (token === "--omit=dev" || token === "--production")
        flags.omitDev = true;
      else if (token === "-D" || token === "--save-dev") flags.saveDev = true;
      else if (token === "-E" || token === "--save-exact")
        flags.saveExact = true;
      else if (token === "--no-global" || token === "--global=false") continue;
      else if (token.startsWith("--registry="))
        registryUrl = token.slice("--registry=".length);
      else if (token.startsWith("-"))
        throw new ZyrkError("ZYRK_USAGE", "Unsupported install option.", {
          remedy:
            "Run zyrk install --help for supported options; use --registry=URL for a custom registry.",
        });
      else specs.push(token);
    }
    progress.update({ phase: "planning" });
    const cwd = options.cwd ?? process.cwd();
    const tools = options.tools
      ? await options.tools()
      : {
          registry: await installRegistry({
            cwd,
            env: options.env,
            version,
            ...(registryUrl === undefined ? {} : { registry: registryUrl }),
          }),
          store: await Store.open({
            root: resolveStoreRoot({ env: options.env }).root,
            create: true,
          }),
        };
    const result = await installProject({
      onProgress: progress.update,
      ...flags,
      env: options.env,
      specs,
      projectDir: cwd,
      ...(options.stdin?.isTTY && options.stderr.isTTY && !parsed.json
        ? {
            requestBuildApproval: (builds: readonly BuildCandidate[]) =>
              promptForBuildApproval(
                builds,
                options.stdin!,
                options.stderr,
                options.env,
              ),
          }
        : {}),
      ...tools,
    });
    progress.close(
      installCompletion(result.readiness, {
        packages: result.packages,
        reused: result.reused,
      }),
    );
    if (parsed.json)
      return emit({
        exitCode: 0,
        stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", ...result })}\n`,
        stderr: "",
      });
    const colorEnabled =
      options.env.NO_COLOR === undefined && options.env.TERM !== "dumb";
    const planColor = options.stdout.isTTY === true && colorEnabled;
    const stderrStyle = {
      isTTY: options.stderr.isTTY === true,
      color: colorEnabled,
    };
    const bothTTY =
      options.stderr.isTTY === true && options.stdout.isTTY === true;
    const summary =
      result.readiness === "plan" && result.plan !== undefined
        ? renderPlanSummary(result.plan, { color: planColor })
        : result.readiness === "lockfile-only"
          ? "Lockfile written; dependencies were not installed.\n"
          : bothTTY
            ? ""
            : `Installed ${result.packages} packages using shared storage (${result.reused} realizations reused); ${result.readiness}.\n`;
    return emit({
      exitCode: 0,
      stdout: summary,
      stderr: renderInstallWarnings(
        result.warnings,
        result.unmetPeers,
        stderrStyle,
      ),
    });
  } catch (error) {
    progress.close();
    return emit(fail(toZyrkError(error, "zyrk install failed."), parsed));
  } finally {
    progress.close();
  }
}

export async function handleToolCommand(
  command: "dlx" | "create",
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
): Promise<number> {
  if (parsed.json) {
    throw new ZyrkError(
      "ZYRK_USAGE",
      `zyrk ${command} does not support --json; the tool owns stdout.`,
      {
        detail: { command },
        remedy: `run zyrk ${command} without --json.`,
      },
    );
  }
  const tail = parsed.commandArgs;
  const first = tail[0];
  if (first === undefined) {
    throw new ZyrkError(
      "ZYRK_USAGE",
      command === "dlx"
        ? "zyrk dlx needs a tool specifier."
        : "zyrk create needs an initializer name.",
      {
        detail: { command },
        remedy:
          command === "dlx"
            ? "use zyrk dlx <package>[@version] [args...]."
            : "use zyrk create <name>[@version] [args...].",
      },
    );
  }
  const tools =
    options.tools === undefined
      ? await defaultTools(options.env, version, options.cwd ?? process.cwd())
      : await options.tools();
  const base = {
    store: tools.store,
    registry: tools.registry,
    args: tail.slice(1),
    cwd: options.cwd ?? process.cwd(),
    env: options.env,
  };
  if (command === "dlx") {
    const result = await runDlx({ ...base, spec: first });
    if (result.exitCode === 0 && options.stderr.isTTY)
      options.stderr.write(
        renderCommandOutput(
          "dlx",
          `zyrk dlx finished ${result.name}@${result.version}.\n`,
          {
            isTTY: true,
            color:
              options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
          },
        ),
      );
    return result.exitCode;
  }
  const isNext = starterSpecFor(first).startsWith("create-next-app@");
  options.stderr.write(
    isNext
      ? tail.includes("--skip-install")
        ? "zyrk: Next scaffolding only; dependency installation was explicitly skipped.\n"
        : "zyrk: Creating Next.js application; dependencies will install with zyrk.\n"
      : "zyrk: This initializer controls its own dependency installation.\n",
  );
  const progress = createInstallProgress(options.stderr, false, {
    color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
  });
  try {
    const result = await runCreate({
      ...base,
      input: first,
      onInstallProgress: progress.update,
    });
    progress.close(
      result.exitCode === 0
        ? {
            title: "Project created successfully.",
            detail:
              "Open the project directory and run its declared scripts with zyrk.",
          }
        : undefined,
    );
    return result.exitCode;
  } finally {
    progress.close();
  }
}

export async function handleDependency(
  command: DependencyCommand,
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  const progress = createInstallProgress(options.stderr, parsed.json, {
    color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
  });
  try {
    const tools =
      options.tools === undefined
        ? await defaultTools(options.env, version, options.cwd ?? process.cwd())
        : await options.tools();
    const result = await runDependencyCommand({
      onProgress: progress.update,
      command,
      env: options.env,
      args: parsed.commandArgs,
      projectDir: options.cwd ?? process.cwd(),
      store: tools.store,
      registry: tools.registry,
      ...(options.stdin?.isTTY && options.stderr.isTTY && !parsed.json
        ? {
            requestBuildApproval: (builds: readonly BuildCandidate[]) =>
              promptForBuildApproval(
                builds,
                options.stdin!,
                options.stderr,
                options.env,
              ),
          }
        : {}),
    });
    progress.close(
      installCompletion(result.readiness, {
        packages: result.packages,
        reused: result.reused,
      }),
    );
    if (parsed.json) {
      return emit({
        exitCode: 0,
        stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", ...result })}\n`,
        stderr: "",
      });
    }
    const colorEnabled =
      options.env.NO_COLOR === undefined && options.env.TERM !== "dumb";
    const planColor = options.stdout.isTTY === true && colorEnabled;
    const stderrStyle = {
      isTTY: options.stderr.isTTY === true,
      color: colorEnabled,
    };
    const bothTTY =
      options.stderr.isTTY === true && options.stdout.isTTY === true;
    const summary =
      result.readiness === "plan" && result.plan !== undefined
        ? renderPlanSummary(result.plan, { color: planColor })
        : bothTTY
          ? ""
          : `Dependency command ${command} completed: ${result.packages} packages, ${result.reused} realizations reused; ${result.readiness}.\n`;
    return emit({
      exitCode: 0,
      stdout: summary,
      stderr: renderInstallWarnings(
        result.warnings,
        result.unmetPeers,
        stderrStyle,
      ),
    });
  } catch (error) {
    progress.close();
    return emit(fail(toZyrkError(error, `zyrk ${command} failed.`), parsed));
  } finally {
    progress.close();
  }
}

export async function handleProject(
  command: string,
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number> {
  try {
    return await runProjectCommand({
      command,
      args: parsed.commandArgs,
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
      stdout: options.stdout,
      stderr: options.stderr,
      json: parsed.json,
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, `zyrk ${command} failed.`), parsed));
  }
}

export async function handleWorkspaces(
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number> {
  try {
    const action = parsed.commandArgs[0];
    if (
      parsed.commandArgs.length > 1 ||
      (action !== undefined && action !== "list")
    ) {
      throw new ZyrkError(
        "ZYRK_USAGE",
        "Unknown workspaces action. Use `zyrk workspaces` or `zyrk workspaces list`.",
        { remedy: "Run `zyrk workspaces --help` for usage." },
      );
    }
    const cwd = options.cwd ?? process.cwd();
    const root = await findWorkspaceRoot(cwd);
    if (!root) {
      throw new ZyrkError(
        "ZYRK_MANIFEST_INVALID",
        "Current directory is not inside a workspace.",
        {
          remedy:
            "Run `zyrk workspaces list` from a workspace root or member declaring `workspaces` in package.json.",
        },
      );
    }
    const project = await discoverWorkspaces(root);
    const plan = planWorkspaceDependencies(project);
    const nameById = new Map(
      project.importers.map((item) => [item.id, item.manifest.name ?? item.id]),
    );
    const workspaces = plan
      .filter((entry) => entry.importer.id !== ".")
      .map((entry) => {
        const localDependencies = [
          ...new Set(
            entry.dependencies
              .filter((edge) => edge.selection.kind === "local")
              .map((edge) =>
                edge.selection.kind === "local"
                  ? (nameById.get(edge.selection.importer) ??
                    edge.selection.importer)
                  : "",
              )
              .filter(Boolean),
          ),
        ].sort();
        const scripts = Object.keys(
          entry.importer.manifest.scripts ?? {},
        ).length;
        return {
          name: entry.importer.manifest.name ?? entry.importer.id,
          version: entry.importer.manifest.version ?? "0.0.0",
          path: entry.importer.id,
          localDependencies,
          scripts,
        };
      });
    const catalogSummary = project.catalogs
      ? {
          default: Object.keys(project.catalogs.default).length,
          named: Object.fromEntries(
            Object.entries(project.catalogs.named).map(([k, v]) => [
              k,
              Object.keys(v).length,
            ]),
          ),
        }
      : undefined;
    if (parsed.json) {
      return emit({
        exitCode: 0,
        stdout: `${JSON.stringify({
          schemaVersion: CLI_JSON_SCHEMA_VERSION,
          status: "ok",
          root: ".",
          workspaces,
          ...(catalogSummary !== undefined ? { catalogs: catalogSummary } : {}),
        })}\n`,
        stderr: "",
      });
    }
    if (workspaces.length === 0) {
      return emit(ok("No workspace packages discovered.\n", parsed));
    }
    const catalogParts =
      catalogSummary !== undefined
        ? [
            ...(catalogSummary.default > 0
              ? [`default: ${catalogSummary.default}`]
              : []),
            ...Object.entries(catalogSummary.named).map(
              ([k, count]) => `${k}: ${count}`,
            ),
          ]
        : [];
    if (options.stdout.isTTY === true) {
      const style = {
        isTTY: true,
        color:
          options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
      };
      const palette = createPalette(style);
      const rows = workspaces.map((ws) => [
        palette.magenta(ws.name),
        palette.dim(ws.version),
        palette.dim(ws.path),
        ws.localDependencies.length
          ? palette.cyan(`→ ${ws.localDependencies.join(", ")}`)
          : palette.dim("—"),
        String(ws.scripts),
      ]);
      let out = renderTable(
        ["Package", "Version", "Path", "Workspace Deps", "Scripts"],
        rows,
        style,
      );
      if (catalogParts.length > 0) {
        out += `${palette.dim(`Catalogs: ${catalogParts.join(", ")}`)}\n`;
      }
      options.stdout.write(out);
      return 0;
    }
    const lines = workspaces.map((ws) => {
      const deps = ws.localDependencies.length
        ? `deps: ${ws.localDependencies.join(", ")}`
        : "deps: none";
      return `${ws.name}@${ws.version}  (${ws.path})  ${deps}  scripts: ${ws.scripts}`;
    });
    if (catalogParts.length > 0) {
      lines.push(`catalogs: ${catalogParts.join(", ")}`);
    }
    return emit(ok(`${lines.join("\n")}\n`, parsed));
  } catch (error) {
    return emit(fail(toZyrkError(error, "zyrk workspaces failed."), parsed));
  }
}

export async function handleOutdated(
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  try {
    const cwd = options.cwd ?? process.cwd();
    const registry =
      options.tools === undefined
        ? await installRegistry({ cwd, env: options.env, version })
        : (await options.tools()).registry;
    return await runOutdatedCommand({
      cwd,
      args: parsed.commandArgs,
      env: options.env,
      registry,
      json: parsed.json,
      isTTY: options.stdout.isTTY === true,
      stdout: options.stdout,
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, "zyrk outdated failed."), parsed));
  }
}

export async function handleDedupe(
  parsed: ParsedArgs,
  options: RunCliOptions,
  version: string,
  emit: EmitFn,
): Promise<number> {
  const progress = createInstallProgress(options.stderr, parsed.json, {
    color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
  });
  try {
    const cwd = options.cwd ?? process.cwd();
    const tools =
      options.tools === undefined
        ? await defaultTools(options.env, version, cwd)
        : await options.tools();
    const result = await runDedupeCommand({
      projectDir: cwd,
      args: parsed.commandArgs,
      store: tools.store,
      registry: tools.registry,
      env: options.env,
      onProgress: progress.update,
    });
    progress.close(
      result.check || result.planOnly
        ? undefined
        : installCompletion(result.readiness, {
            packages: result.afterNodes,
          }),
    );
    if (parsed.json) {
      return emit({
        exitCode: result.exitCode,
        stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", ...result })}\n`,
        stderr: "",
      });
    }
    const colorEnabled =
      options.env.NO_COLOR === undefined && options.env.TERM !== "dumb";
    const stderrStyle = {
      isTTY: options.stderr.isTTY === true,
      color: colorEnabled,
    };
    const bothTTY =
      options.stderr.isTTY === true && options.stdout.isTTY === true;
    const line = result.check
      ? result.removedDuplicates > 0
        ? `Dedupe check: ${result.removedDuplicates} duplicate node(s) can be collapsed (${result.beforeNodes} -> ${result.afterNodes}).\n`
        : `Dedupe check: no collapsible duplicates (${result.beforeNodes} nodes).\n`
      : result.planOnly
        ? `Dedupe plan: ${result.beforeNodes} -> ${result.afterNodes} nodes (${result.removedDuplicates} duplicate(s) collapsible).\n`
        : bothTTY
          ? ""
          : `Dedupe complete: ${result.beforeNodes} -> ${result.afterNodes} nodes (${result.removedDuplicates} duplicate(s) removed).\n`;
    return emit({
      exitCode: result.exitCode,
      stdout: line,
      stderr: renderInstallWarnings(result.warnings, undefined, stderrStyle),
    });
  } catch (error) {
    progress.close();
    return emit(fail(toZyrkError(error, "zyrk dedupe failed."), parsed));
  } finally {
    progress.close();
  }
}

export async function handleStore(
  command: "store" | "projects",
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number> {
  try {
    const store =
      options.tools === undefined
        ? await Store.open({
            root: resolveStoreRoot({ env: options.env }).root,
            create: false,
          })
        : (await options.tools()).store;
    const result = await runStoreCommand({
      command,
      args: parsed.commandArgs,
      store,
      cwd: options.cwd ?? process.cwd(),
      json: parsed.json,
    });
    if (parsed.json) {
      return emit({
        exitCode: 0,
        stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok", ...(result as Record<string, unknown>) })}\n`,
        stderr: "",
      });
    }
    return emit({
      exitCode: 0,
      stdout: `${JSON.stringify(result)}\n`,
      stderr: "",
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, `zyrk ${command} failed.`), parsed));
  }
}

export async function tryRunDeclaredScript(
  command: string,
  parsed: ParsedArgs,
  options: RunCliOptions,
  emit: EmitFn,
): Promise<number | undefined> {
  const cwd = options.cwd ?? process.cwd();
  const boundary = await findProjectBoundary(cwd);
  if (!boundary) return undefined;
  let declared = false;
  try {
    const manifest = JSON.parse(
      await readFile(path.join(boundary, "package.json"), "utf8"),
    ) as { scripts?: unknown };
    if (
      isPlainObject(manifest.scripts) &&
      Object.hasOwn(manifest.scripts, command) &&
      typeof manifest.scripts[command] === "string"
    )
      declared = true;
  } catch {
    // Preserve the normal unknown-command diagnostic when no valid
    // project script can be identified.
  }
  if (!declared) return undefined;
  try {
    return await runProjectCommand({
      command: "run",
      args: [command, ...parsed.commandArgs],
      cwd,
      env: options.env,
      stdout: options.stdout,
      stderr: options.stderr,
      json: parsed.json,
    });
  } catch (error) {
    return emit(fail(toZyrkError(error, `zyrk ${command} failed.`), parsed));
  }
}

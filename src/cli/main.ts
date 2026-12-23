/** zyrk command dispatch (SPEC 15).
 * Native handlers share validated graph and registry adapters; delegated registry
 * operations preserve npm arguments. Global install rejection precedes effects.
 * Unsupported command modes fail explicitly in their handler.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { DependencyCommand } from "../commands/dependencies.ts";
import { ZyrkError, toZyrkError } from "../errors.ts";
import { suggestCommand } from "./completion.ts";
import {
  handleCompletion,
  handleDedupe,
  handleDependency,
  handleInstall,
  handleMaintenanceLike,
  handleNext,
  handleOutdated,
  handleProject,
  handleRevokeApprovals,
  handleSelfUpdate,
  handleStore,
  handleToolCommand,
  handleWorkspaces,
  packageRoot,
  tryRunDeclaredScript,
  type RunCliOptions,
  type ToolEnvironment,
} from "./handlers.ts";
import {
  CLI_JSON_SCHEMA_VERSION,
  helpText,
  IMPLEMENTED_COMMANDS,
  KNOWN_COMMANDS,
  requestedCommandHelp,
} from "./help.ts";
import {
  delegateToNpm,
  DELEGATED_COMMAND_NAMES,
  isDelegatedCommand,
} from "./npm-delegate.ts";
import {
  type CliOutput,
  fail,
  globalInstallError,
  ok,
  sanitizeCommandToken,
} from "./output.ts";
import { isGlobalInstallRequest, parseArgs, type ParsedArgs } from "./parse.ts";
import { renderCommandError, renderCommandOutput } from "./terminal.ts";

export {
  CLI_JSON_SCHEMA_VERSION,
  helpText,
  ZyrkError,
  type CliOutput,
  type RunCliOptions,
  type ToolEnvironment,
};

/**
 * Pure dispatch: no filesystem, network, or subprocess effects. Returns the
 * exact bytes for stdout/stderr and the process exit code.
 */
export function dispatch(
  parsed: ParsedArgs,
  context: { version: string; env: NodeJS.ProcessEnv },
): CliOutput {
  if (parsed.version) {
    return ok(`${context.version}\n`, parsed);
  }
  if (parsed.help || parsed.command === undefined) {
    return ok(helpText(context.version), parsed);
  }
  const command = parsed.command;
  if (isGlobalInstallRequest(command, parsed.commandArgs, context.env)) {
    return fail(globalInstallError(command), parsed);
  }
  if (!KNOWN_COMMANDS.has(command)) {
    const shown = sanitizeCommandToken(command);
    const suggestion = suggestCommand(command, [
      ...KNOWN_COMMANDS,
      ...DELEGATED_COMMAND_NAMES,
    ]);
    const placementHint =
      command.includes("://") || parsed.argsBeforeCommand.length > 0
        ? " If this was an option value, use the --flag=value form or place the command first."
        : "";
    return fail(
      new ZyrkError("ZYRK_USAGE", `unknown command: ${shown}.`, {
        detail: { command: shown },
        remedy: `${suggestion ? `Did you mean zyrk ${suggestion}? ` : ""}Run \`zyrk --help\` for the documented command list.${placementHint}`,
      }),
      parsed,
      helpText(context.version),
    );
  }
  if (!IMPLEMENTED_COMMANDS.has(command)) {
    return fail(
      new ZyrkError(
        "ZYRK_NOT_IMPLEMENTED",
        `zyrk ${command} is not implemented yet.`,
        {
          detail: { command },
          remedy:
            "Only documented, implemented commands are advertised; this one is on the roadmap.",
        },
      ),
      parsed,
    );
  }
  throw new ZyrkError(
    "ZYRK_INTERNAL",
    `implemented command ${command} bypassed runCli.`,
    {
      detail: { command },
      remedy: "report this unreachable dispatch failure",
    },
  );
}

function readCliVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(packageRoot(), "package.json"), "utf8"),
    ) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

const MAINTENANCE_LIKE_COMMANDS = new Set([
  "fetch",
  "audit",
  "approve-builds",
  "rebuild",
  "repair",
  "patch",
  "patch-commit",
  "deploy",
  "docker",
]);

/** Parse, dispatch, delegate, or run a tool, and emit. The only impure seam. */
export async function runCli(options: RunCliOptions): Promise<number> {
  const parsed = parseArgs(options.argv);
  const version = (options.readVersion ?? readCliVersion)();
  const emit = (result: CliOutput): number => {
    const interactive =
      !parsed.json &&
      !parsed.help &&
      !parsed.version &&
      options.stdout.isTTY === true &&
      parsed.command !== undefined &&
      !isDelegatedCommand(parsed.command);
    const style = {
      isTTY: interactive,
      color:
        interactive &&
        options.env.NO_COLOR === undefined &&
        options.env.TERM !== "dumb",
    };
    if (result.stdout !== "")
      options.stdout.write(
        interactive
          ? renderCommandOutput(
              parsed.command ?? "command",
              result.stdout,
              style,
            )
          : result.stdout,
      );
    if (result.stderr !== "")
      options.stderr.write(
        result.exitCode !== 0
          ? renderCommandError(result.stderr, {
              ...style,
              isTTY: options.stderr.isTTY === true && !parsed.json,
            })
          : result.stderr,
      );
    return result.exitCode;
  };
  if (
    !parsed.help &&
    !parsed.version &&
    parsed.command &&
    isGlobalInstallRequest(parsed.command, parsed.commandArgs, options.env)
  )
    return emit(fail(globalInstallError(parsed.command), parsed));
  // Delegation bypasses dispatch and forwards every non-zyrk token verbatim.
  if (
    !parsed.help &&
    !parsed.version &&
    parsed.command !== undefined &&
    isDelegatedCommand(parsed.command)
  ) {
    try {
      const forwarded = [...parsed.argsBeforeCommand];
      if (parsed.json && !parsed.argsAfterCommand.includes("--json")) {
        forwarded.push("--json");
      }
      forwarded.push(...parsed.argsAfterCommand);
      return await delegateToNpm({
        command: parsed.command,
        args: forwarded,
        env: options.env,
        stderr: options.stderr,
      });
    } catch (error) {
      return emit(
        fail(
          toZyrkError(error, "zyrk failed while delegating to npm."),
          parsed,
        ),
      );
    }
  }
  if (!parsed.help && !parsed.version && parsed.command !== undefined) {
    const help = requestedCommandHelp(parsed.command, parsed.commandArgs);
    if (help !== undefined) return emit(ok(help, parsed));
  }
  if (!parsed.help && !parsed.version && parsed.command === "completion")
    return handleCompletion(parsed, options, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    parsed.command === "approve-builds" &&
    parsed.commandArgs[0] === "--revoke"
  )
    return handleRevokeApprovals(parsed, options, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    parsed.command &&
    MAINTENANCE_LIKE_COMMANDS.has(parsed.command)
  )
    return handleMaintenanceLike(
      parsed.command,
      parsed,
      options,
      version,
      emit,
    );
  if (!parsed.help && !parsed.version && parsed.command === "next")
    return handleNext(parsed, options, emit);
  if (!parsed.help && !parsed.version && parsed.command === "self-update")
    return handleSelfUpdate(parsed, options, version, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    (parsed.command === "install" || parsed.command === "i")
  )
    return handleInstall(parsed, options, version, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    (parsed.command === "dlx" || parsed.command === "create")
  ) {
    try {
      return await handleToolCommand(parsed.command, parsed, options, version);
    } catch (error) {
      return emit(
        fail(toZyrkError(error, `zyrk ${parsed.command} failed.`), parsed),
      );
    }
  }
  if (
    !parsed.help &&
    !parsed.version &&
    (parsed.command === "add" ||
      parsed.command === "remove" ||
      parsed.command === "update" ||
      parsed.command === "import")
  )
    return handleDependency(
      parsed.command as DependencyCommand,
      parsed,
      options,
      version,
      emit,
    );
  if (
    !parsed.help &&
    !parsed.version &&
    (parsed.command === "run" ||
      parsed.command === "exec" ||
      parsed.command === "list" ||
      parsed.command === "why" ||
      parsed.command === "licenses" ||
      parsed.command === "doctor")
  )
    return handleProject(parsed.command, parsed, options, emit);
  if (!parsed.help && !parsed.version && parsed.command === "outdated")
    return handleOutdated(parsed, options, version, emit);
  if (!parsed.help && !parsed.version && parsed.command === "dedupe")
    return handleDedupe(parsed, options, version, emit);
  if (!parsed.help && !parsed.version && parsed.command === "workspaces")
    return handleWorkspaces(parsed, options, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    (parsed.command === "store" || parsed.command === "projects")
  )
    return handleStore(parsed.command, parsed, options, emit);
  if (
    !parsed.help &&
    !parsed.version &&
    parsed.command !== undefined &&
    !KNOWN_COMMANDS.has(parsed.command) &&
    parsed.argsBeforeCommand.length === 0
  ) {
    const scriptExit = await tryRunDeclaredScript(
      parsed.command,
      parsed,
      options,
      emit,
    );
    if (scriptExit !== undefined) return scriptExit;
  }

  return emit(dispatch(parsed, { version, env: options.env }));
}

/** CLI output formatting and error envelope helpers. */
import { exitCodeFor, ZyrkError } from "../errors.ts";
import type { InstallResult } from "../install/run.ts";
import { sanitizeDiagnostic } from "../log.ts";
import { stripControlChars } from "../util/common.ts";
import { CLI_JSON_SCHEMA_VERSION } from "./help.ts";
import type { ParsedArgs } from "./parse.ts";
import type { InstallCompletion } from "./progress.ts";

export type CliOutput = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export function installCompletion(
  readiness: InstallResult["readiness"],
  stats?: { packages?: number; reused?: number },
): InstallCompletion {
  switch (readiness) {
    case "ready":
      if (stats?.packages !== undefined) {
        const noun = stats.packages === 1 ? "package" : "packages";
        const reused =
          stats.reused !== undefined ? ` (${stats.reused} reused)` : "";
        return {
          title: `Installed ${stats.packages} ${noun}${reused}`,
          detail: "Verified shared store · standard node_modules",
        };
      }
      return {
        title: "Installed from the verified shared store.",
        detail: "Your project still uses node_modules and normal imports.",
      };
    case "intentionally-unbuilt":
      return {
        tone: "attention",
        title: "Installed; some dependency builds were intentionally skipped.",
        detail:
          "Review build policy before running packages that need those builds.",
      };
    case "fetched":
      return { title: "Verified package sources in the shared store." };
    case "lockfile-only":
      return { title: "Lockfile updated; dependencies were not installed." };
    case "build-review":
      return { title: "Build review saved; dependency scripts were not run." };
    case "plan":
      return {
        tone: "attention",
        title: "Plan computed; no files were changed.",
        detail: "Run the command without --plan to apply these changes.",
      };
  }
}

export function ok(stdout: string, parsed: ParsedArgs): CliOutput {
  if (!parsed.json) return { exitCode: 0, stdout, stderr: "" };
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "ok" })}\n`,
    stderr: "",
  };
}

export function fail(
  error: ZyrkError,
  parsed: ParsedArgs,
  stdoutHint = "",
): CliOutput {
  const human =
    `zyrk: error ${error.code}: ${error.message}` +
    (error.remedy === undefined ? "" : `\n${error.remedy}`);
  if (!parsed.json) {
    return {
      exitCode: exitCodeFor(error),
      stdout: stdoutHint,
      stderr: `${human}\n`,
    };
  }
  const body: Record<string, unknown> = {
    schemaVersion: CLI_JSON_SCHEMA_VERSION,
    status: "error",
    code: error.code,
    message: error.message,
  };
  if (error.remedy !== undefined) body.remedy = error.remedy;
  return {
    exitCode: exitCodeFor(error),
    stdout: `${JSON.stringify(sanitizeDiagnostic(body))}\n`,
    stderr: "",
  };
}

/**
 * Echo a command token back safely: drop control characters, cap length,
 * and strip URL userinfo so error output cannot leak credentials or forge
 * terminal sequences.
 */
export function sanitizeCommandToken(token: string): string {
  const oneLine = stripControlChars(token);
  const capped = oneLine.length > 64 ? `${oneLine.slice(0, 64)}…` : oneLine;
  return capped.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@/]*@)?/, "$1");
}

export function globalInstallError(command: string): ZyrkError {
  return new ZyrkError(
    "ZYRK_GLOBAL_INSTALL_UNSUPPORTED",
    `zyrk does not install packages globally (requested: zyrk ${command} with global-install mode).`,
    {
      detail: { command },
      remedy:
        "Shared storage is not global installation. Run npm directly, for example: " +
        "npm install --global <package-spec>. zyrk will not run npm for you.",
    },
  );
}

/** Load the minimum-release-age rules that govern one operation. */
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { findProjectBoundary, resolveConfigFile } from "../config/paths.ts";
import { ZyrkError } from "../errors.ts";
import {
  parseReleaseAgeRule,
  type ReleaseAgePolicy,
} from "../resolve/release-age.ts";
import { isPlainObject } from "../util/common.ts";
import { isErrno } from "../util/fsx.ts";
import { findWorkspaceRoot } from "./workspaces.ts";

export const RELEASE_AGE_KEYS = [
  "minimumReleaseAge",
  "minimumReleaseAgeExclude",
] as const;

async function readTable(
  file: string,
  what: string,
): Promise<Record<string, unknown>> {
  const denied = (): ZyrkError =>
    new ZyrkError(
      "ZYRK_POLICY_DENIED",
      `Cannot read ${what}, so its release policy cannot be enforced.`,
      { remedy: `Make ${what} a readable JSON object, then retry.` },
    );
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return {};
    throw denied();
  }
  if (!isPlainObject(raw)) throw denied();
  return raw;
}

/** Undefined when neither the user nor the project sets a minimum. */
export async function loadReleaseAgePolicy(options: {
  env: NodeJS.ProcessEnv;
  /** Any directory inside the project; its root manifest supplies policy. */
  projectDir: string;
}): Promise<ReleaseAgePolicy | undefined> {
  const invalid =
    (where: string) =>
    (message: string): never => {
      throw new ZyrkError(
        "ZYRK_POLICY_DENIED",
        `Cannot apply the ${where} release policy: ${message}`,
        { remedy: `Correct the setting in the ${where} configuration.` },
      );
    };
  const root =
    (await findWorkspaceRoot(options.projectDir)) ??
    (await findProjectBoundary(options.projectDir));
  const user = await readTable(
    resolveConfigFile({ env: options.env }),
    "the zyrk user configuration",
  );
  const manifest =
    root === null
      ? {}
      : await readTable(
          path.join(root, "package.json"),
          "the root package.json",
        );
  const rules = [
    parseReleaseAgeRule(user, "user", invalid("user")),
    parseReleaseAgeRule(
      isPlainObject(manifest.zyrk) ? manifest.zyrk : {},
      "project",
      invalid("project"),
    ),
  ].filter((rule) => rule !== undefined);
  return rules.length === 0 ? undefined : { rules, now: Date.now() };
}

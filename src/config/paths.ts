import { stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isErrno } from "../util/fsx.ts";

/**
 * Platform placement (SPEC 7.1) and store root resolution.
 *
 * These are design defaults implemented as real code paths; nothing here is a
 * reference to files that must already exist.
 */

export type PlatformPaths = {
  /** Directory holding the managed store's parent (`.../zyrk/store/v1`). */
  storeRoot: string;
  /** User configuration file. */
  configFile: string;
};

export type StoreRootResolution = {
  root: string;
  source: "default" | "env-override";
  overrideVariable?: string;
};

export const STORE_DIR_ENV = "ZYRK_STORE_DIR";

export function platformPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): PlatformPaths {
  if (platform === "win32") {
    const localRaw = env["LOCALAPPDATA"];
    const appRaw = env["APPDATA"];
    const localAppData =
      localRaw !== undefined &&
      localRaw !== "" &&
      path.win32.isAbsolute(localRaw)
        ? localRaw
        : path.join(home, "AppData", "Local");
    const appData =
      appRaw !== undefined && appRaw !== "" && path.win32.isAbsolute(appRaw)
        ? appRaw
        : path.join(home, "AppData", "Roaming");
    return {
      storeRoot: path.join(localAppData, "zyrk", "store", "v1"),
      configFile: path.join(appData, "zyrk", "config.json"),
    };
  }
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    // Explicit XDG locations win on macOS too, matching the Linux branch:
    // ignoring them makes user policy invisible to anyone who configures
    // zyrk through the environment (and breaks isolated test homes).
    const xdg = (key: string): string => {
      const raw = env[key];
      return raw !== undefined && raw !== "" && path.isAbsolute(raw)
        ? raw
        : support;
    };
    return {
      storeRoot: path.join(xdg("XDG_DATA_HOME"), "zyrk", "store", "v1"),
      configFile: path.join(xdg("XDG_CONFIG_HOME"), "zyrk", "config.json"),
    };
  }
  const dataRaw = env["XDG_DATA_HOME"];
  const configRaw = env["XDG_CONFIG_HOME"];
  const dataHome =
    dataRaw !== undefined && dataRaw !== "" && path.isAbsolute(dataRaw)
      ? dataRaw
      : path.join(home, ".local", "share");
  const configHome =
    configRaw !== undefined && configRaw !== "" && path.isAbsolute(configRaw)
      ? configRaw
      : path.join(home, ".config");
  return {
    storeRoot: path.join(dataHome, "zyrk", "store", "v1"),
    configFile: path.join(configHome, "zyrk", "config.json"),
  };
}

export function resolveStoreRoot(
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
  } = {},
): StoreRootResolution {
  const env = options.env ?? process.env;
  const override = env[STORE_DIR_ENV];
  if (override !== undefined && override !== "") {
    return {
      root: path.resolve(override),
      source: "env-override",
      overrideVariable: STORE_DIR_ENV,
    };
  }
  const defaults = platformPaths(
    env,
    options.platform ?? process.platform,
    options.home ?? os.homedir(),
  );
  return { root: defaults.storeRoot, source: "default" };
}

/** Config file location for the current environment. */
export function resolveConfigFile(
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
  } = {},
): string {
  const env = options.env ?? process.env;
  return platformPaths(
    env,
    options.platform ?? process.platform,
    options.home ?? os.homedir(),
  ).configFile;
}

/**
 * Find the project boundary starting at `cwd`: the nearest ancestor that has
 * a `package.json`. Workspace-aware boundaries arrive with the resolver
 * milestone; this function answers "which directory does a command act on".
 */
export async function findProjectBoundary(
  startDir: string,
): Promise<string | null> {
  let current = path.resolve(startDir);
  for (;;) {
    try {
      const info = await stat(path.join(current, "package.json"));
      if (info.isFile()) return current;
    } catch (error) {
      if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

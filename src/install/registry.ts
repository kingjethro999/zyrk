/** Shared data-only registry configuration for every native CLI command. */
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { ZyrkError } from "../errors.ts";
import { RegistryClient, DEFAULT_REGISTRY } from "../fetch/registry.ts";
import { isErrno } from "../util/fsx.ts";
import { findProjectBoundary } from "../config/paths.ts";
import { findWorkspaceRoot } from "./workspaces.ts";
import { cleanUrl } from "./lock.ts";
import { registryRequestDeadline } from "./budgets.ts";

function envValue(
  env: NodeJS.ProcessEnv,
  lower: string,
  upper: string,
): string | undefined {
  const first = env[lower];
  if (first !== undefined && first !== "") return first;
  const second = env[upper];
  return second !== undefined && second !== "" ? second : undefined;
}

export async function installRegistry(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  version: string;
  registry?: string;
}): Promise<RegistryClient> {
  let registry = DEFAULT_REGISTRY;
  const auth = Object.create(null) as Record<string, string>;
  const scopedRegistries = Object.create(null) as Record<string, string>;
  const home = options.env.HOME ?? os.homedir();
  const project =
    (await findWorkspaceRoot(options.cwd)) ??
    (await findProjectBoundary(options.cwd)) ??
    options.cwd;
  const userConfigFile = path.resolve(
    envValue(options.env, "npm_config_userconfig", "NPM_CONFIG_USERCONFIG") ??
      path.join(home, ".npmrc"),
  );
  const projectConfigFile = path.resolve(path.join(project, ".npmrc"));
  const sources: Array<{ file: string; trustedUserConfig: boolean }> = [
    { file: userConfigFile, trustedUserConfig: true },
  ];
  if (projectConfigFile !== userConfigFile) {
    sources.push({ file: projectConfigFile, trustedUserConfig: false });
  }
  for (const { file, trustedUserConfig } of sources) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (cause) {
      if (isErrno(cause, "ENOENT")) continue;
      throw new ZyrkError(
        "ZYRK_POLICY_DENIED",
        "Cannot read npm registry configuration.",
        {
          remedy: "Make the user and project .npmrc readable before retrying.",
        },
      );
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";"))
        continue;
      const index = trimmed.indexOf("=");
      if (index < 1) continue;
      const key = trimmed.slice(0, index).trim();
      const isScopedAuth =
        /^\/\//.test(key) &&
        /:(?:_authToken|_auth|username|_password)$/.test(key);
      const isUnsupportedAuth =
        /^(?:_authToken|_auth|username|_password|certfile|keyfile)$/.test(
          key,
        ) || /:(?:certfile|keyfile)$/.test(key);
      const isRegistry = key === "registry";
      const isScopedRegistry = /^@.+:registry$/.test(key);
      const isStrictSsl = key === "strict-ssl";
      if (
        !isScopedAuth &&
        !isUnsupportedAuth &&
        !isRegistry &&
        !isScopedRegistry &&
        !isStrictSsl
      ) {
        continue;
      }
      let value = trimmed.slice(index + 1).trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      if (/\$\{[^}]+\}/.test(value)) {
        if (!trustedUserConfig) {
          throw new ZyrkError(
            "ZYRK_POLICY_DENIED",
            "Project .npmrc may not expand host environment variables.",
            {
              remedy:
                "Move environment-variable-backed registry settings to your user ~/.npmrc.",
            },
          );
        }
        value = value.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
          const expanded = options.env[name];
          if (expanded === undefined)
            throw new ZyrkError(
              "ZYRK_POLICY_DENIED",
              "Registry configuration requires a missing environment variable.",
              {
                remedy:
                  "Set the environment variables referenced by your npm registry configuration.",
              },
            );
          return expanded;
        });
      }
      if (isScopedAuth) {
        if (!trustedUserConfig) {
          throw new ZyrkError(
            "ZYRK_POLICY_DENIED",
            "Project .npmrc may not declare registry credentials.",
            {
              remedy:
                "Move URL-scoped credentials to your user ~/.npmrc instead of committing them to a project.",
            },
          );
        }
        auth[key] = value;
      } else if (isUnsupportedAuth) {
        throw new ZyrkError(
          "ZYRK_POLICY_DENIED",
          "Registry credentials must use a supported URL-scoped auth setting.",
          {
            remedy:
              "Use a URL-scoped _authToken or Basic credential entry in .npmrc; unsupported auth configuration is never ignored.",
          },
        );
      }
      if (isRegistry) registry = value;
      if (isScopedRegistry) scopedRegistries[key.slice(0, -9)] = value;
      if (isStrictSsl && (value.toLowerCase() === "false" || value === "0"))
        throw new ZyrkError(
          "ZYRK_POLICY_DENIED",
          "Disabling registry TLS verification is not supported.",
          {
            remedy:
              "Configure a trusted HTTPS registry with valid TLS certificates.",
          },
        );
    }
  }
  const envStrictSsl = envValue(
    options.env,
    "npm_config_strict_ssl",
    "NPM_CONFIG_STRICT_SSL",
  )?.toLowerCase();
  if (envStrictSsl === "false" || envStrictSsl === "0")
    throw new ZyrkError(
      "ZYRK_POLICY_DENIED",
      "Disabling registry TLS verification is not supported.",
      { remedy: "Configure trusted HTTPS certificates." },
    );
  registry =
    options.registry ??
    envValue(options.env, "npm_config_registry", "NPM_CONFIG_REGISTRY") ??
    registry;
  const validate = (registry: string): void => {
    if (!cleanUrl(registry))
      throw new ZyrkError(
        "ZYRK_POLICY_DENIED",
        "Registry URL must be HTTP(S) without credentials, query parameters, or fragments.",
        {
          remedy:
            "Use a credential-free registry URL and configure URL-scoped credentials separately in .npmrc.",
        },
      );
    const url = new URL(registry);
    if (
      url.protocol !== "https:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      throw new ZyrkError(
        "ZYRK_POLICY_DENIED",
        "Remote registries require HTTPS.",
        {
          remedy:
            "Select an HTTPS registry; HTTP is limited to loopback development registries.",
        },
      );
  };
  validate(registry);
  for (const selected of Object.values(scopedRegistries)) validate(selected);
  return new RegistryClient({
    registry,
    scopedRegistries,
    requestDeadlineMs: registryRequestDeadline(options.env),
    userAgent: `zyrk/${options.version}`,
    fetchOptions: auth,
  });
}

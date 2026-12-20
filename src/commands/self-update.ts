/**
 * Update the zyrk executable itself from its GitHub releases.
 *
 * This is the one deliberate exception to "zyrk never installs packages
 * globally": it installs only the downloaded, SHA-256-verified zyrk release
 * tarball with npm, exactly like install.sh / install.ps1. It never selects
 * or installs any other package, never touches the store, lockfile, or
 * project, and refuses to run from a source checkout (a checkout updates
 * with git; a published binary updates with this command).
 */

import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gt, valid } from "semver";
import { ZyrkError } from "../errors.ts";
import { rmrfNoFollow } from "../util/fsx.ts";

export const RELEASES_BASE = "https://github.com/kingjethro999/zyrk";
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_DIGEST_BYTES = 4 * 1024;
const MAX_REDIRECTS = 5;
const TAG_PATTERN =
  /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

export type SelfUpdateDeps = {
  currentVersion: string;
  runningFromSource: boolean;
  resolveLatestTag: () => Promise<string>;
  fetchBytes: (url: string, maxBytes?: number) => Promise<Uint8Array>;
  installGlobal: (tarballPath: string) => Promise<number>;
};

export type SelfUpdateResult = {
  status: "current" | "update-available" | "updated" | "reinstalled";
  currentVersion: string;
  latestVersion: string;
  changed: boolean;
};

function usage(message: string, remedy: string): ZyrkError {
  return new ZyrkError("ZYRK_USAGE", message, { remedy });
}

function tagVersion(tag: string): string {
  const match = TAG_PATTERN.exec(tag);
  const version = match?.[1] === undefined ? null : valid(match[1]);
  if (version === null)
    throw usage(
      `zyrk self-update: '${tag}' is not a valid release tag.`,
      "Use a release version such as v1.2.3, or omit --version for the latest release.",
    );
  return version;
}

function pinTag(spec: string): string {
  const bare = spec.startsWith("v") ? spec.slice(1) : spec;
  const version = valid(bare);
  if (version === null)
    throw usage(
      `zyrk self-update: '${spec}' is not a valid version.`,
      "Use a release version such as v1.2.3, or omit --version for the latest release.",
    );
  return `v${version}`;
}

type Flags = { check: boolean; force: boolean; pin?: string };

function parseFlags(args: readonly string[]): Flags {
  const flags: Flags = { check: false, force: false };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--check") flags.check = true;
    else if (token === "--force") flags.force = true;
    else if (token === "--version") {
      const value = args[index + 1];
      if (value === undefined)
        throw usage(
          "zyrk self-update: --version needs a value such as v1.2.3.",
          "Pass --version vX.Y.Z, or omit it to use the latest release.",
        );
      flags.pin = pinTag(value);
      index += 1;
    } else if (token.startsWith("--version=")) {
      flags.pin = pinTag(token.slice("--version=".length));
    } else if (token.startsWith("-")) {
      throw usage(
        `zyrk self-update: unsupported option '${token}'.`,
        "Run zyrk self-update --help for supported options.",
      );
    } else {
      throw usage(
        `zyrk self-update: unexpected argument '${token}'.`,
        "self-update takes no positional arguments; use --version vX.Y.Z to pin a release.",
      );
    }
  }
  return flags;
}

async function fetchHttpsFollow(
  initialUrl: string,
  timeoutMs: number,
  networkError: (cause: unknown) => ZyrkError,
): Promise<{ response: Response; finalUrl: URL }> {
  let current = new URL(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== "https:") {
      throw new ZyrkError(
        "ZYRK_FETCH_REFUSED",
        "zyrk self-update refuses non-HTTPS URLs or redirects.",
        {
          remedy:
            "Report this failure; release artifacts are only fetched over HTTPS.",
        },
      );
    }
    let response: Response;
    try {
      response = await fetch(current.href, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw networkError(cause);
    }
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get("location")
    ) {
      await response.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECTS) {
        throw new ZyrkError(
          "ZYRK_FETCH_REFUSED",
          "zyrk self-update refused too many redirects.",
          { remedy: "Retry zyrk self-update later." },
        );
      }
      const location = response.headers.get("location")!;
      try {
        current = new URL(location, current);
      } catch (cause) {
        throw networkError(cause);
      }
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new ZyrkError(
    "ZYRK_FETCH_REFUSED",
    "zyrk self-update refused too many redirects.",
    { remedy: "Retry zyrk self-update later." },
  );
}

/** Resolve the newest release tag via the releases/latest redirect (no API). */
export async function resolveLatestReleaseTag(
  base: string = RELEASES_BASE,
): Promise<string> {
  const baseUrl = new URL(base);
  const expectedPrefix = `${baseUrl.pathname.replace(/\/$/, "")}/releases/tag/`;
  const { response, finalUrl } = await fetchHttpsFollow(
    `${base}/releases/latest`,
    60_000,
    (cause) =>
      new ZyrkError(
        "ZYRK_FETCH_FAILED",
        "zyrk self-update could not reach GitHub releases.",
        {
          remedy: "Check network connectivity, then retry zyrk self-update.",
          cause,
        },
      ),
  );
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new ZyrkError(
      "ZYRK_FETCH_FAILED",
      `zyrk self-update could not resolve the latest release (HTTP ${response.status}).`,
      {
        detail: { status: response.status },
        remedy:
          "Check https://github.com/kingjethro999/zyrk/releases and retry.",
      },
    );
  }
  if (
    finalUrl.origin !== baseUrl.origin ||
    !finalUrl.pathname.startsWith(expectedPrefix)
  ) {
    throw new ZyrkError(
      "ZYRK_FETCH_REFUSED",
      "zyrk self-update refused an unexpected release redirect target.",
      {
        remedy:
          "Retry zyrk self-update or pin a release with --version vX.Y.Z.",
      },
    );
  }
  const segments = finalUrl.pathname.split("/").filter(Boolean);
  return decodeURIComponent(segments[segments.length - 1] ?? "");
}

/** Download one release artifact with an https-only, size-bounded fetch. */
export async function fetchReleaseBytes(
  url: string,
  maxBytes: number = MAX_ARTIFACT_BYTES,
): Promise<Uint8Array> {
  const parsed = new URL(url);
  const { response } = await fetchHttpsFollow(
    url,
    300_000,
    (cause) =>
      new ZyrkError(
        "ZYRK_FETCH_FAILED",
        `zyrk self-update could not download ${parsed.pathname.split("/").pop() ?? "the release artifact"}.`,
        {
          detail: { status: "network" },
          remedy: "Check network connectivity, then retry zyrk self-update.",
          cause,
        },
      ),
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ZyrkError(
      "ZYRK_FETCH_FAILED",
      `zyrk self-update could not download ${parsed.pathname.split("/").pop() ?? "the release artifact"} (HTTP ${response.status}).`,
      {
        detail: { status: response.status },
        remedy:
          "The release may not exist yet; check https://github.com/kingjethro999/zyrk/releases, then retry.",
      },
    );
  }
  if (response.body === null)
    throw new ZyrkError(
      "ZYRK_FETCH_FAILED",
      "zyrk self-update received an empty response downloading a release artifact.",
      { remedy: "Retry zyrk self-update." },
    );
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new ZyrkError(
        "ZYRK_FETCH_REFUSED",
        `zyrk self-update refused a release artifact larger than the ${maxBytes} byte bound.`,
        {
          remedy:
            "Report this failure; published zyrk release assets are far smaller.",
        },
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function runSelfUpdateCommand(options: {
  args: readonly string[];
  deps: SelfUpdateDeps;
}): Promise<SelfUpdateResult> {
  const flags = parseFlags(options.args);
  const { deps } = options;
  if (deps.runningFromSource)
    throw usage(
      "zyrk self-update cannot update a source checkout.",
      "This executable is running from TypeScript source. Update the checkout with git, or install a released zyrk with install.sh and run self-update from that binary.",
    );
  const current = valid(
    deps.currentVersion.startsWith("v")
      ? deps.currentVersion.slice(1)
      : deps.currentVersion,
  );
  if (current === null)
    throw new ZyrkError(
      "ZYRK_INTERNAL",
      "zyrk self-update could not determine the current zyrk version.",
      { remedy: "Reinstall zyrk with install.sh, then retry." },
    );
  const tag = flags.pin ?? (await deps.resolveLatestTag());
  const latest = tagVersion(tag);
  const updateAvailable = gt(latest, current);

  if (flags.check)
    return {
      status: updateAvailable ? "update-available" : "current",
      currentVersion: current,
      latestVersion: latest,
      changed: false,
    };
  if (!updateAvailable && !flags.force) {
    if (latest === current)
      return {
        status: "current",
        currentVersion: current,
        latestVersion: latest,
        changed: false,
      };
    throw usage(
      `zyrk self-update: release ${tag} is older than the installed ${current}.`,
      "Pass --force to downgrade zyrk deliberately, or omit --version to update to the latest release.",
    );
  }

  const asset = `zyrk-${latest}.tgz`;
  const base = `${RELEASES_BASE}/releases/download/${tag}`;
  const [tarball, digestFile] = await Promise.all([
    deps.fetchBytes(`${base}/${asset}`, MAX_ARTIFACT_BYTES),
    deps.fetchBytes(`${base}/${asset}.sha256`, MAX_DIGEST_BYTES),
  ]);
  const expected = new TextDecoder().decode(digestFile).trim().split(/\s+/)[0];
  if (expected === undefined || !SHA256_PATTERN.test(expected))
    throw new ZyrkError(
      "ZYRK_INTEGRITY_FAILED",
      `zyrk self-update could not verify release ${tag}: its SHA-256 file is malformed.`,
      {
        remedy:
          "Refusing to install. Report this release, then retry zyrk self-update.",
      },
    );
  const actual = createHash("sha256").update(tarball).digest("hex");
  if (actual !== expected.toLowerCase())
    throw new ZyrkError(
      "ZYRK_INTEGRITY_FAILED",
      `zyrk self-update refused release ${tag}: SHA-256 mismatch (downloaded ${actual}, published ${expected.toLowerCase()}).`,
      {
        remedy:
          "The download is corrupt or altered. Retry zyrk self-update; if it persists, report the release.",
      },
    );

  const directory = await mkdtemp(path.join(os.tmpdir(), "zyrk-self-update-"));
  try {
    const tarballPath = path.join(directory, asset);
    await writeFile(tarballPath, tarball, { mode: 0o600 });
    const exitCode = await deps.installGlobal(tarballPath);
    if (exitCode !== 0)
      throw new ZyrkError(
        "ZYRK_INTERNAL",
        `npm could not install the downloaded zyrk ${latest} release (exit ${exitCode}).`,
        {
          detail: { exitCode },
          remedy:
            "Run install.sh manually, or install the release tarball with npm install --global <tarball>.",
        },
      );
  } finally {
    await rmrfNoFollow(directory).catch(() => {});
  }
  return {
    status: latest === current ? "reinstalled" : "updated",
    currentVersion: current,
    latestVersion: latest,
    changed: true,
  };
}

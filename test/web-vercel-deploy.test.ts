import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gte, valid } from "semver";
import { describe, expect, it } from "vitest";

/**
 * The site deploys from a fresh Vercel checkout: no machine-local approvals,
 * a cold store, and whatever Node major Vercel selects. These hermetic
 * assertions pin the configuration facts the deploy depends on: bootstrap
 * from this checkout's installer (not a stale npm pin), a pinned Node 24.x
 * runtime, a security-patched Next.js, and no stale portable build
 * approvals. Regression: zyrk@0.6.6 hard-failed headless frozen installs
 * on the unapproved unrs-resolver build, so Vercel never built.
 */

const webDir = fileURLToPath(new URL("../web/", import.meta.url));

function readJson<T>(relative: string): T {
  return JSON.parse(readFileSync(path.join(webDir, relative), "utf8")) as T;
}

interface VercelConfig {
  installCommand?: string;
  buildCommand?: string;
}

interface WebManifest {
  engines?: { node?: string };
  dependencies?: Record<string, string>;
}

interface ApprovedBuild {
  name?: string;
  version?: string;
  sourceId?: string;
}

interface ZyrkLockNode {
  name?: string;
  version?: string;
  source?: string;
}

describe("web Vercel deployment configuration", () => {
  it("bootstraps zyrk from the checkout installer, never a stale npm pin", () => {
    const config = readJson<VercelConfig>("vercel.json");
    // Fetch the installer over HTTPS: a dev container scoped to web/ may
    // not expose the repository parent, so a relative ../install.sh path
    // is unreachable there. The fetched script resolves the latest release.
    expect(config.installCommand).toMatch(
      /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/kingjethro999\/zyrk\/main\/install\.sh \| sh && /,
    );
    expect(config.installCommand).toContain("zyrk install --frozen-lockfile");
    expect(config.installCommand).not.toContain("zyrk@0.6.6");
    expect(config.installCommand).not.toContain("npm install --global");
    expect(config.buildCommand).toBe("zyrk run build");
  });

  it("pins Node 24.x instead of drifting to Vercel's newest major", () => {
    const manifest = readJson<WebManifest>("package.json");
    expect(manifest.engines?.node).toBe("24.x");
  });

  it("uses a Next.js release at or past the security-patched floor", () => {
    const manifest = readJson<WebManifest>("package.json");
    const nextSpec = manifest.dependencies?.next;
    expect(nextSpec).toBeDefined();
    expect(valid(nextSpec)).not.toBeNull();
    expect(gte(nextSpec!, "16.5.3")).toBe(true);
  });

  it("carries no stale portable build approvals", () => {
    // Fresh checkouts start with no local approvals, so any build candidate
    // in the graph needs a portable exact-source entry here — and entries
    // must match the locked graph exactly. (unrs-resolver 1.13.0 dropped
    // its postinstall, leaving the graph with no candidates at all; a stale
    // 1.12.2 entry was removed rather than left to mislead reviewers.)
    const workspacePath = path.join(webDir, "zyrk-workspace.json");
    if (!existsSync(workspacePath)) return;
    const workspace = readJson<{ approvedBuilds?: ApprovedBuild[] }>(
      "zyrk-workspace.json",
    );
    const lock = readJson<{ zyrk?: { nodes?: Record<string, ZyrkLockNode> } }>(
      "package-lock.json",
    );
    const nodes = Object.values(lock.zyrk?.nodes ?? {});
    for (const approval of workspace.approvedBuilds ?? []) {
      const node = nodes.find(
        (candidate) =>
          candidate.name === approval.name &&
          candidate.version === approval.version &&
          candidate.source === approval.sourceId,
      );
      expect(node).toBeDefined();
    }
  });

  it("keeps the Turbopack additional-roots adapter files the config loads", () => {
    const config = readFileSync(path.join(webDir, "next.config.ts"), "utf8");
    expect(config).toContain("zyrk-turbopack");
    expect(
      existsSync(path.join(webDir, "next.config.zyrk-turbopack.cjs")),
    ).toBe(true);
    expect(existsSync(path.join(webDir, "next.config.zyrk-original.ts"))).toBe(
      true,
    );
  });
});

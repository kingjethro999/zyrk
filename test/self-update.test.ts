import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchReleaseBytes,
  resolveLatestReleaseTag,
  runSelfUpdateCommand,
  type SelfUpdateDeps,
} from "../src/commands/self-update.ts";
import { runCli } from "../src/cli/main.ts";

const TARBALL = new TextEncoder().encode("fake zyrk release tarball");
const digest = createHash("sha256").update(TARBALL).digest("hex");

function fakeDeps(
  overrides: Partial<SelfUpdateDeps> = {},
): SelfUpdateDeps & { installed: string[] } {
  const installed: string[] = [];
  const deps: SelfUpdateDeps = {
    currentVersion: "1.0.0",
    runningFromSource: false,
    resolveLatestTag: async () => "v1.2.0",
    fetchBytes: async (url) =>
      url.endsWith(".sha256")
        ? new TextEncoder().encode(`${digest}  zyrk-1.2.0.tgz\n`)
        : TARBALL,
    installGlobal: async (tarballPath) => {
      installed.push(tarballPath);
      expect(readFileSync(tarballPath)).toEqual(Buffer.from(TARBALL));
      return 0;
    },
    ...overrides,
  };
  return Object.assign(deps, { installed });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runSelfUpdateCommand", () => {
  it("reports current without downloading when already at the latest release", async () => {
    const deps = fakeDeps({ resolveLatestTag: async () => "v1.0.0" });
    deps.fetchBytes = vi.fn(async () => {
      throw new Error("must not download");
    });
    const result = await runSelfUpdateCommand({ args: [], deps });
    expect(result).toEqual({
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      changed: false,
    });
    expect(deps.installed).toEqual([]);
  });

  it("--check reports availability without downloading or installing", async () => {
    const deps = fakeDeps();
    deps.fetchBytes = vi.fn(async () => {
      throw new Error("must not download");
    });
    const result = await runSelfUpdateCommand({ args: ["--check"], deps });
    expect(result.status).toBe("update-available");
    expect(result.changed).toBe(false);
    expect(deps.installed).toEqual([]);
  });

  it("verifies SHA-256 and installs the downloaded tarball on update", async () => {
    const deps = fakeDeps();
    const urls: string[] = [];
    const fetchBytes = deps.fetchBytes;
    deps.fetchBytes = async (url) => {
      urls.push(url);
      return fetchBytes(url);
    };
    const result = await runSelfUpdateCommand({ args: [], deps });
    expect(result).toEqual({
      status: "updated",
      currentVersion: "1.0.0",
      latestVersion: "1.2.0",
      changed: true,
    });
    expect(urls).toEqual([
      "https://github.com/kingjethro999/zyrk/releases/download/v1.2.0/zyrk-1.2.0.tgz",
      "https://github.com/kingjethro999/zyrk/releases/download/v1.2.0/zyrk-1.2.0.tgz.sha256",
    ]);
    expect(deps.installed).toHaveLength(1);
    expect(existsSync(deps.installed[0]!)).toBe(false);
  });

  it("refuses a SHA-256 mismatch and never installs", async () => {
    const deps = fakeDeps({
      fetchBytes: async (url) =>
        url.endsWith(".sha256")
          ? new TextEncoder().encode(`${"0".repeat(64)}  zyrk-1.2.0.tgz\n`)
          : TARBALL,
    });
    await expect(
      runSelfUpdateCommand({ args: [], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_INTEGRITY_FAILED" });
    expect(deps.installed).toEqual([]);
  });

  it("refuses to update a source checkout", async () => {
    const deps = fakeDeps({ runningFromSource: true });
    await expect(
      runSelfUpdateCommand({ args: [], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
  });

  it("requires --force for a pinned downgrade but allows it with --force", async () => {
    const deps = fakeDeps({ currentVersion: "2.0.0" });
    await expect(
      runSelfUpdateCommand({ args: ["--version", "v1.2.0"], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
    const forced = await runSelfUpdateCommand({
      args: ["--version", "v1.2.0", "--force"],
      deps: fakeDeps({ currentVersion: "2.0.0" }),
    });
    expect(forced.status).toBe("updated");
    expect(forced.latestVersion).toBe("1.2.0");
  });

  it("refuses to silently downgrade when the resolved latest tag is older", async () => {
    const deps = fakeDeps({
      currentVersion: "2.0.0",
      resolveLatestTag: async () => "v1.2.0",
    });
    await expect(
      runSelfUpdateCommand({ args: [], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
    expect(deps.installed).toEqual([]);
  });

  it("--force reinstalls the same version", async () => {
    const deps = fakeDeps({ resolveLatestTag: async () => "v1.0.0" });
    const result = await runSelfUpdateCommand({ args: ["--force"], deps });
    expect(result.status).toBe("reinstalled");
    expect(deps.installed).toHaveLength(1);
  });

  it("rejects unknown flags, positionals, and malformed pins as usage errors", async () => {
    const deps = fakeDeps();
    await expect(
      runSelfUpdateCommand({ args: ["--bogus"], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
    await expect(
      runSelfUpdateCommand({ args: ["extra"], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
    await expect(
      runSelfUpdateCommand({ args: ["--version", "../evil"], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
    await expect(
      runSelfUpdateCommand({ args: ["--version"], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
  });

  it("surfaces a nonzero npm install exit instead of claiming success", async () => {
    const deps = fakeDeps({ installGlobal: async () => 3 });
    await expect(
      runSelfUpdateCommand({ args: [], deps }),
    ).rejects.toMatchObject({ code: "ZYRK_INTERNAL" });
  });
});

function captureStream(): {
  chunks: string[];
  write(chunk: string): boolean;
} {
  const chunks: string[] = [];
  return {
    chunks,
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
  };
}

describe("zyrk self-update CLI", () => {
  it("checks for updates as JSON without touching the network seams", async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const exit = await runCli({
      argv: ["self-update", "--check", "--json"],
      env: {},
      stdout,
      stderr,
      readVersion: () => "1.0.0",
      selfUpdate: fakeDeps(),
    });
    expect(exit).toBe(0);
    const body = JSON.parse(stdout.chunks.join("")) as Record<string, unknown>;
    expect(body.command).toBe("self-update");
    expect(body.status).toBe("update-available");
    expect(body.changed).toBe(false);
    expect(stderr.chunks.join("")).toBe("");
  });

  it("refuses source checkouts with a usage exit code", async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const exit = await runCli({
      argv: ["self-update", "--check"],
      env: {},
      stdout,
      stderr,
      readVersion: () => "1.0.0",
      selfUpdate: fakeDeps({ runningFromSource: true }),
    });
    expect(exit).toBe(2);
    expect(stderr.chunks.join("")).toContain("ZYRK_USAGE");
  });

  it("documents the command in help and its own usage text", async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    expect(
      await runCli({
        argv: ["--help"],
        env: {},
        stdout,
        stderr,
        readVersion: () => "1.0.0",
      }),
    ).toBe(0);
    expect(stdout.chunks.join("")).toContain("self-update");

    const usage = captureStream();
    expect(
      await runCli({
        argv: ["self-update", "--help"],
        env: {},
        stdout: usage,
        stderr,
        readVersion: () => "1.0.0",
      }),
    ).toBe(0);
    expect(usage.chunks.join("")).toContain("Usage: zyrk self-update");
  });

  it("refuses HTTP redirect downgrades and oversized digest payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://evil.example/releases/tag/v1.2.3" },
          }),
      ),
    );
    await expect(
      resolveLatestReleaseTag("https://github.com/kingjethro999/zyrk"),
    ).rejects.toMatchObject({ code: "ZYRK_FETCH_REFUSED" });

    const cancel = vi.fn(async () => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(8192));
                controller.close();
              },
              cancel,
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(
      fetchReleaseBytes(
        "https://github.com/kingjethro999/zyrk/releases/download/v1.2.3/zyrk-1.2.3.tgz.sha256",
        4096,
      ),
    ).rejects.toMatchObject({ code: "ZYRK_FETCH_REFUSED" });
  });
});

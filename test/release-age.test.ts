import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import { parseReleaseAgeRule } from "../src/resolve/release-age.ts";
import { Store } from "../src/store/layout.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubPackage,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

const HOUR = 3_600_000;
const ago = (hours: number): string =>
  new Date(Date.now() - hours * HOUR).toISOString();
const code = (value: string) => ({
  "index.js": { data: `module.exports=${JSON.stringify(value)};` },
});

let root = "";
let project = "";
let store: Store;
let server: StubRegistry | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zyrk-release-age-"));
  project = path.join(root, "app");
  await mkdir(project);
  store = await Store.open({ root: path.join(root, "store"), create: true });
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rmrfNoFollow(root);
});

async function serve(packages: StubPackage[]): Promise<void> {
  await server?.close();
  server = await startStubRegistry(packages);
}

async function manifest(
  fields: Record<string, unknown>,
  directory = project,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "app", version: "1.0.0", ...fields }),
  );
}

async function userPolicy(policy: Record<string, unknown>): Promise<void> {
  await mkdir(path.join(root, "config/zyrk"), { recursive: true });
  await writeFile(
    path.join(root, "config/zyrk/config.json"),
    JSON.stringify(policy),
  );
}

async function cli(...argv: string[]) {
  let out = "";
  let err = "";
  const registry = new RegistryClient({
    registry: server!.url,
    userAgent: "test",
  });
  const exit = await runCli({
    argv,
    cwd: project,
    env: {
      ...process.env,
      ZYRK_STORE_DIR: store.root,
      XDG_CONFIG_HOME: path.join(root, "config"),
    },
    tools: async () => ({ store, registry }),
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (err += s) },
  });
  return { exit, out, err };
}

async function locked(): Promise<string[]> {
  const doc = JSON.parse(
    await readFile(path.join(project, "package-lock.json"), "utf8"),
  ) as {
    zyrk: {
      nodes: Record<string, { name: string; version: string }>;
      workspaceGraph?: {
        nodes: Array<{ kind: string; name: string; version: string }>;
      };
    };
  };
  // Workspace locks keep their graph separately and leave `nodes` empty.
  const nodes =
    doc.zyrk.workspaceGraph?.nodes.filter((node) => node.kind !== "local") ??
    Object.values(doc.zyrk.nodes);
  return nodes.map((node) => `${node.name}@${node.version}`).sort();
}

/** alpha 1.1.0 is an hour old; everything else is long published. */
const freshAlpha: StubPackage = {
  name: "alpha",
  versions: [
    { version: "1.0.0", files: code("1.0.0"), publishedAt: ago(900) },
    { version: "1.1.0", files: code("1.1.0"), publishedAt: ago(1) },
  ],
};

describe("release age settings", () => {
  const parse = (table: Record<string, unknown>) =>
    parseReleaseAgeRule(table, "project", (message) => {
      throw new Error(message);
    });

  it.each([
    [90, 90],
    ["45m", 45],
    ["12h", 720],
    ["3d", 4320],
    ["2w", 20160],
  ])("reads %s as %d minutes", (value, minutes) => {
    expect(parse({ minimumReleaseAge: value })?.minutes).toBe(minutes);
  });

  it("is inactive when unset or zero", () => {
    expect(parse({})).toBeUndefined();
    expect(parse({ minimumReleaseAge: 0 })).toBeUndefined();
  });

  it.each([-1, 1.5, "3 days", "d", "", null, true, "99999w"])(
    "rejects %s instead of guessing",
    (value) => {
      expect(() => parse({ minimumReleaseAge: value })).toThrow(
        /minimumReleaseAge/,
      );
    },
  );

  it.each(["*", "@scope", "alpha@^1.0.0", "alpha@", 5, "Alpha/*"])(
    "rejects the exclusion %s",
    (value) => {
      expect(() =>
        parse({ minimumReleaseAge: 5, minimumReleaseAgeExclude: [value] }),
      ).toThrow(/minimumReleaseAgeExclude/);
    },
  );
});

describe("publish time requests", () => {
  const client = (options: object = {}): RegistryClient =>
    new RegistryClient({
      registry: server!.url,
      userAgent: "test",
      retries: 0,
      ...options,
    });

  it("are bounded separately from install metadata", async () => {
    await serve([freshAlpha]);
    // Real full documents exceed the install-metadata limit.
    const times = await client({ maxMetadataBytes: 10 }).publishTimes("alpha");
    expect(Object.keys(times)).toEqual(
      expect.arrayContaining(["1.0.0", "1.1.0"]),
    );
    await expect(
      client({ maxHistoryBytes: 10 }).publishTimes("alpha"),
    ).rejects.toMatchObject({ code: "ZYRK_FETCH_REFUSED" });
    await expect(
      client({ maxTotalHistoryBytes: 10 }).publishTimes("alpha"),
    ).rejects.toMatchObject({ code: "ZYRK_FETCH_REFUSED" });
  });

  it("all complete when more are queued than may run at once", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `pkg-${index}`);
    await serve(names.map((name) => ({ ...freshAlpha, name })));
    const registry = client();
    const failing = registry.publishTimes("absent").catch(() => "failed");
    const results = await Promise.all(
      names.map((name) => registry.publishTimes(name)),
    );
    expect(await failing).toBe("failed");
    expect(results.every((times) => times["1.1.0"] !== undefined)).toBe(true);
  });
});

describe("minimum release age", () => {
  it("selects the newest version old enough and reports what it held back", async () => {
    await serve([freshAlpha]);
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    const result = await cli("install");
    expect(result.err).toContain("alpha 1.1.0");
    expect(result.exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.0.0"]);
  });

  it("does not gate anything without a policy", async () => {
    await serve([freshAlpha]);
    await manifest({ dependencies: { alpha: "^1.0.0" } });
    expect((await cli("install")).exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.1.0"]);
    expect(server!.metadataRequests).not.toContain("full:alpha");
  });

  it("applies to transitive dependencies", async () => {
    await serve([
      freshAlpha,
      {
        name: "host",
        versions: [
          {
            version: "1.0.0",
            files: code("host"),
            deps: { alpha: "^1.0.0" },
            publishedAt: ago(900),
          },
        ],
      },
    ]);
    await manifest({
      dependencies: { host: "1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    expect((await cli("install")).exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.0.0", "host@1.0.0"]);
  });

  it("moves the latest tag back to the newest eligible stable release", async () => {
    await serve([
      {
        name: "alpha",
        versions: [
          { version: "1.0.0", files: code("a"), publishedAt: ago(900) },
          { version: "1.5.0", files: code("b"), publishedAt: ago(800) },
          { version: "2.0.0-rc.1", files: code("c"), publishedAt: ago(700) },
          { version: "2.0.0", files: code("d"), publishedAt: ago(2) },
          // Mature, but newer than what the tag named: never promoted.
          { version: "3.0.0", files: code("e"), publishedAt: ago(700) },
        ],
        tags: { latest: "2.0.0" },
      },
    ]);
    await manifest({ zyrk: { minimumReleaseAge: "1d" } });
    expect((await cli("add", "alpha")).exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.5.0"]);
  });

  it.each([
    ["an exact version", "2.0.0"],
    ["a range", "^2.0.0"],
    // A tag may fall back within its major; 2.x has nothing older.
    ["a tag", "next"],
  ])("refuses %s that only a fresh release satisfies", async (_kind, spec) => {
    await serve([
      {
        name: "alpha",
        versions: [
          { version: "1.0.0", files: code("a"), publishedAt: ago(900) },
          { version: "2.0.0", files: code("b"), publishedAt: ago(1) },
        ],
        tags: { latest: "1.0.0", next: "2.0.0" },
      },
    ]);
    await manifest({
      dependencies: { alpha: spec },
      zyrk: { minimumReleaseAge: "1d" },
    });
    const result = await cli("install", "--json");
    expect(result.exit).toBe(1);
    const failure = `${result.out}${result.err}`;
    expect(failure).toContain("ZYRK_POLICY_DENIED");
    expect(failure).toContain("alpha@2.0.0");
    expect(failure).toContain("minimumReleaseAgeExclude");
  });

  it.each(["alpha", "alpha@1.1.0"])(
    "lets a reviewed exclusion %s through",
    async (exclusion) => {
      await serve([freshAlpha]);
      await manifest({
        dependencies: { alpha: "^1.0.0" },
        zyrk: {
          minimumReleaseAge: "1d",
          minimumReleaseAgeExclude: [exclusion],
        },
      });
      expect((await cli("install")).exit).toBe(0);
      expect(await locked()).toEqual(["alpha@1.1.0"]);
    },
  );

  it("excludes a whole scope", async () => {
    await serve([{ ...freshAlpha, name: "@corp/alpha" }]);
    await manifest({
      dependencies: { "@corp/alpha": "^1.0.0" },
      zyrk: {
        minimumReleaseAge: "1d",
        minimumReleaseAgeExclude: ["@corp/*"],
      },
    });
    expect((await cli("install")).exit).toBe(0);
    expect(await locked()).toEqual(["@corp/alpha@1.1.0"]);
  });

  it("does not let a project weaken or exempt itself from the user policy", async () => {
    await serve([freshAlpha]);
    await userPolicy({ minimumReleaseAge: "1d" });
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: {
        minimumReleaseAge: "1m",
        minimumReleaseAgeExclude: ["alpha"],
      },
    });
    expect((await cli("install")).exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.0.0"]);
  });

  it("keeps versions the lockfile already selected", async () => {
    await serve([
      freshAlpha,
      {
        name: "beta",
        versions: [
          { version: "1.0.0", files: code("beta"), publishedAt: ago(900) },
        ],
      },
    ]);
    await manifest({ dependencies: { alpha: "^1.0.0" } });
    expect((await cli("install")).exit).toBe(0);
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    expect((await cli("install", "--frozen-lockfile")).exit).toBe(0);
    expect((await cli("add", "beta")).exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.1.0", "beta@1.0.0"]);
  });

  it("skips the full document when nothing in the package is recent", async () => {
    await serve([
      {
        name: "alpha",
        versions: [
          { version: "1.0.0", files: code("a"), publishedAt: ago(900) },
        ],
      },
    ]);
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    expect((await cli("install")).exit).toBe(0);
    expect(server!.metadataRequests).not.toContain("full:alpha");
  });

  it("fails closed when the registry reports no publish times", async () => {
    await serve([
      { name: "alpha", versions: [{ version: "1.0.0", files: code("a") }] },
    ]);
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    const result = await cli("install");
    expect(result.exit).toBe(1);
    expect(result.err).toContain("ZYRK_POLICY_DENIED");
    expect(result.err).toContain("publish times");
  });

  it("rejects a malformed setting before resolving", async () => {
    await serve([freshAlpha]);
    await manifest({
      dependencies: { alpha: "^1.0.0" },
      zyrk: { minimumReleaseAge: "soon" },
    });
    const result = await cli("install");
    expect(result.exit).toBe(1);
    expect(result.err).toContain("minimumReleaseAge");
    expect(server!.metadataRequests).toEqual([]);
  });

  it("covers every member of a workspace", async () => {
    await serve([freshAlpha]);
    await manifest({
      name: "mono",
      workspaces: ["packages/*"],
      zyrk: { minimumReleaseAge: "1d" },
    });
    await manifest(
      { name: "member", dependencies: { alpha: "^1.0.0" } },
      path.join(project, "packages/member"),
    );
    const result = await cli("install");
    expect(result.err).toContain("alpha 1.1.0");
    expect(result.exit).toBe(0);
    expect(await locked()).toEqual(["alpha@1.0.0"]);
  });

  it("explains a workspace dependency that only a fresh release satisfies", async () => {
    await serve([freshAlpha]);
    await manifest({
      name: "mono",
      workspaces: ["packages/*"],
      zyrk: { minimumReleaseAge: "1d" },
    });
    await manifest(
      { name: "member", dependencies: { alpha: "1.1.0" } },
      path.join(project, "packages/member"),
    );
    const result = await cli("install");
    expect(result.exit).toBe(1);
    expect(result.err).toContain("ZYRK_POLICY_DENIED");
    expect(result.err).toContain("alpha@1.1.0");
  });

  it("gates one-off tools, which run what they download", async () => {
    const tool = (version: string, hours: number) => ({
      version,
      files: {
        "cli.js": { data: "#!/usr/bin/env node\nprocess.exit(0);\n" },
      },
      bin: { tool: "cli.js" },
      publishedAt: ago(hours),
    });
    await serve([{ name: "tool", versions: [tool("1.0.0", 1)] }]);
    await userPolicy({ minimumReleaseAge: "1d" });
    const result = await cli("dlx", "tool");
    expect(result.exit).toBe(1);
    expect(result.err).toContain("ZYRK_POLICY_DENIED");
  });

  it("does not advertise withheld versions as available updates", async () => {
    await serve([freshAlpha]);
    await manifest({
      dependencies: { alpha: "1.0.0" },
      zyrk: { minimumReleaseAge: "1d" },
    });
    expect((await cli("install")).exit).toBe(0);
    const result = await cli("outdated", "--exit-code");
    expect(result.out).toContain("up to date");
    expect(result.exit).toBe(0);
  });
});

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import { Store } from "../src/store/layout.ts";
import { pathExists, rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

let root = "";
let project = "";
let store: Store;
let server: StubRegistry | undefined;

const files = { "index.js": { data: "module.exports=1;" } };

async function serve(alphaVersions: string[]): Promise<void> {
  await server?.close();
  server = await startStubRegistry([
    {
      name: "alpha",
      versions: alphaVersions.map((version) => ({ version, files })),
    },
    { name: "beta", versions: [{ version: "1.0.0", files }] },
  ]);
}

const member = (name: string, alpha?: string): Promise<void> =>
  manifest(path.join(project, "packages", name), {
    name,
    version: "1.0.0",
    ...(alpha === undefined ? {} : { dependencies: { alpha } }),
  });

async function manifest(directory: string, doc: object): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "package.json"), JSON.stringify(doc));
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zyrk-ws-preview-"));
  project = path.join(root, "mono");
  await manifest(project, {
    name: "mono",
    version: "1.0.0",
    workspaces: ["packages/*"],
  });
  await member("one", "^1.0.0");
  await member("two", "^1.0.0");
  store = await Store.open({ root: path.join(root, "store"), create: true });
  await serve(["1.0.0"]);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rmrfNoFollow(root);
});

async function cli(argv: string[], cwd = project) {
  let out = "";
  let err = "";
  const registry = new RegistryClient({
    registry: server!.url,
    userAgent: "test",
  });
  const code = await runCli({
    argv,
    cwd,
    env: {
      ...process.env,
      ZYRK_STORE_DIR: store.root,
      XDG_CONFIG_HOME: path.join(root, "config"),
    },
    tools: async () => ({ store, registry }),
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (err += s) },
  });
  return { code, out, err };
}

const projectFiles = async (): Promise<string[]> =>
  Promise.all(
    [
      "package.json",
      "package-lock.json",
      "packages/one/package.json",
      "packages/two/package.json",
    ].map((file) => readFile(path.join(project, file), "utf8")),
  );

describe("workspace inspection", () => {
  it("reports the installed version as current in a workspace member", async () => {
    expect((await cli(["install"])).code).toBe(0);
    const clean = await cli(["outdated", "-r", "--exit-code", "--json"]);
    expect(JSON.parse(clean.out)).toMatchObject({ outdated: [] });
    expect(clean.code).toBe(0);
  });

  it("reports an available update for the member that can take it", async () => {
    await serve(["1.0.0", "1.1.0"]);
    await member("one", "1.0.0");
    expect((await cli(["install"])).code).toBe(0);
    await member("one", "^1.0.0");
    const result = await cli(["outdated", "--workspace", "one", "--json"]);
    expect(JSON.parse(result.out)).toMatchObject({
      outdated: [{ package: "alpha", current: "1.0.0", wanted: "1.1.0" }],
    });
  });
});

describe("workspace plans", () => {
  it("previews an addition for one member and writes nothing", async () => {
    expect((await cli(["install"])).code).toBe(0);
    const before = await projectFiles();
    const result = await cli(
      ["add", "beta", "--plan", "--json"],
      path.join(project, "packages/one"),
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      readiness: "plan",
      plan: {
        direct: {
          added: [{ name: "beta", to: "^1.0.0", workspace: "one" }],
          updated: [],
          removed: [],
        },
        packages: {
          added: [{ name: "beta", to: "1.0.0" }],
          updated: [],
          removed: [],
        },
      },
    });
    expect(await projectFiles()).toEqual(before);
  });

  it("names the member in the human summary", async () => {
    expect((await cli(["install"])).code).toBe(0);
    const result = await cli(
      ["add", "beta", "--plan"],
      path.join(project, "packages/one"),
    );
    expect(`${result.out}${result.err}`).toMatch(/beta@\^1\.0\.0 .*one/);
  });

  it("previews a first install without creating a lock or links", async () => {
    const result = await cli(["install", "--plan"]);
    expect(result.code).toBe(0);
    expect(await pathExists(path.join(project, "package-lock.json"))).toBe(
      false,
    );
    expect(await pathExists(path.join(project, "node_modules"))).toBe(false);
  });
});

describe("workspace dedupe", () => {
  /** Relaxing `one` keeps its locked 1.0.0 while `two` already has 1.1.0. */
  async function splitVersions(): Promise<void> {
    await serve(["1.0.0", "1.1.0"]);
    await member("one", "1.0.0");
    expect((await cli(["install"])).code).toBe(0);
    await member("one", "^1.0.0");
    expect((await cli(["install"])).code).toBe(0);
  }

  it("fails --check while members hold collapsible versions", async () => {
    await splitVersions();
    const before = await projectFiles();
    const result = await cli(["dedupe", "--check", "--json"]);
    expect(JSON.parse(result.out)).toMatchObject({
      beforeNodes: 2,
      afterNodes: 1,
      removedDuplicates: 1,
    });
    expect(result.code).toBe(1);
    expect(await projectFiles()).toEqual(before);
  });

  it("collapses them across every member", async () => {
    await splitVersions();
    const result = await cli(["dedupe", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      beforeNodes: 2,
      afterNodes: 1,
    });
    const check = await cli(["dedupe", "--check"]);
    expect(check.out).toContain("no collapsible duplicates");
    expect(check.code).toBe(0);
  });
});

describe("previews with platform-specific packages", () => {
  const foreign = process.platform === "win32" ? "linux" : "win32";

  beforeEach(async () => {
    await rmrfNoFollow(project);
    await manifest(project, {
      name: "app",
      version: "1.0.0",
      dependencies: { native: "1.0.0" },
    });
    await server!.close();
    server = await startStubRegistry([
      {
        name: "native",
        versions: [
          {
            version: "1.0.0",
            files,
            optionalDeps: { "native-here": "1.0.0", "native-other": "1.0.0" },
          },
        ],
      },
      {
        name: "native-here",
        versions: [{ version: "1.0.0", files, os: [process.platform] }],
      },
      {
        name: "native-other",
        versions: [{ version: "1.0.0", files, os: [foreign] }],
      },
      { name: "beta", versions: [{ version: "1.0.0", files }] },
    ]);
    expect((await cli(["install"])).code).toBe(0);
  });

  it("does not plan the removal of another platform's variant", async () => {
    const result = await cli(["add", "beta", "--plan", "--json"]);
    expect(JSON.parse(result.out).plan.packages).toEqual({
      added: [{ name: "beta", to: "1.0.0" }],
      updated: [],
      removed: [],
    });
  });

  it("does not count another platform's variant as a removed duplicate", async () => {
    const result = await cli(["dedupe", "--json"]);
    expect(JSON.parse(result.out)).toMatchObject({
      beforeNodes: 3,
      afterNodes: 3,
      removedDuplicates: 0,
    });
  });
});

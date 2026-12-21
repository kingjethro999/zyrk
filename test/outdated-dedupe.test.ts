import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import { Store } from "../src/store/layout.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

let root = "";
let server: StubRegistry | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (root) await rmrfNoFollow(root);
  root = "";
});

async function cli(
  argv: string[],
  cwd: string,
  store: Store,
  registry: RegistryClient,
) {
  let out = "";
  let err = "";
  const code = await runCli({
    argv,
    cwd,
    env: {
      ...process.env,
      ZYRK_STORE_DIR: store.root,
      XDG_CONFIG_HOME: path.join(root, "config"),
    },
    tools: async () => ({ store, registry }),
    stdout: {
      write: (s) => {
        out += s;
      },
    },
    stderr: {
      write: (s) => {
        err += s;
      },
    },
  });
  return { code, out, err };
}

describe("outdated and dedupe commands", () => {
  it("reports outdated direct dependencies in human and JSON output and honors --exit-code", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "zyrk-outdated-"));
    const project = path.join(root, "app");
    const store = await Store.open({
      root: path.join(root, "store"),
      create: true,
    });
    const packages = [
      {
        name: "alpha",
        versions: [
          {
            version: "1.0.0",
            files: { "index.js": { data: "module.exports=1;" } },
          },
        ],
      },
      {
        name: "beta",
        versions: [
          {
            version: "1.0.0",
            files: { "index.js": { data: "module.exports=1;" } },
          },
        ],
      },
    ];
    server = await startStubRegistry(packages);
    const registry = new RegistryClient({
      registry: server.url,
      userAgent: "test",
    });

    await import("node:fs/promises").then((fs) =>
      fs.mkdir(project, { recursive: true }),
    );
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: { alpha: "^1.0.0" },
        devDependencies: { beta: "^1.0.0" },
      }),
    );
    expect((await cli(["install"], project, store, registry)).code).toBe(0);

    // Up to date before new versions appear.
    const clean = await cli(
      ["outdated", "--exit-code"],
      project,
      store,
      registry,
    );
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("up to date");

    // Restart registry with newer minor (wanted) and major (latest) versions.
    await server.close();
    server = await startStubRegistry([
      {
        name: "alpha",
        versions: [
          {
            version: "1.0.0",
            files: { "index.js": { data: "module.exports=1;" } },
          },
          {
            version: "1.2.0",
            files: { "index.js": { data: "module.exports=2;" } },
          },
          {
            version: "2.0.0",
            files: { "index.js": { data: "module.exports=3;" } },
          },
        ],
      },
      {
        name: "beta",
        versions: [
          {
            version: "1.0.0",
            files: { "index.js": { data: "module.exports=1;" } },
          },
        ],
      },
    ]);
    const registry2 = new RegistryClient({
      registry: server.url,
      userAgent: "test",
    });

    const jsonRes = await cli(
      ["outdated", "--json", "--exit-code"],
      project,
      store,
      registry2,
    );
    expect(jsonRes.code).toBe(1);
    const parsed = JSON.parse(jsonRes.out) as {
      outdated: Array<{
        package: string;
        current: string;
        wanted: string;
        latest: string;
        type: string;
      }>;
    };
    expect(parsed.outdated).toEqual([
      {
        package: "alpha",
        current: "1.0.0",
        wanted: "1.2.0",
        latest: "2.0.0",
        type: "dependencies",
      },
    ]);

    const human = await cli(["outdated"], project, store, registry2);
    expect(human.code).toBe(0);
    expect(human.out).toContain("alpha");
    expect(human.out).toContain("1.2.0");
    expect(human.out).toContain("2.0.0");
  });

  it("detects collapsible duplicates with dedupe --check and collapses them with dedupe", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "zyrk-dedupe-"));
    const project = path.join(root, "app");
    const store = await Store.open({
      root: path.join(root, "store"),
      create: true,
    });
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(project, { recursive: true }),
    );
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: {
          shared: "^1.0.0",
          wrap: "^1.0.0",
        },
      }),
    );

    // Phase 1: shared@1.0.0 and shared@1.1.0 exist; direct pin gets 1.0.0 while
    // wrap@^1.0.0 gets 1.1.0, producing a lockfile with 3 nodes.
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: {
          shared: "1.0.0",
          wrap: "^1.0.0",
        },
      }),
    );
    server = await startStubRegistry([
      {
        name: "shared",
        versions: [
          {
            version: "1.0.0",
            files: { "index.js": { data: "module.exports='1.0.0';" } },
          },
          {
            version: "1.1.0",
            files: { "index.js": { data: "module.exports='1.1.0';" } },
          },
        ],
      },
      {
        name: "wrap",
        versions: [
          {
            version: "1.0.0",
            deps: { shared: "^1.0.0" },
            files: {
              "index.js": { data: "module.exports=require('shared');" },
            },
          },
        ],
      },
    ]);
    const reg2 = new RegistryClient({
      registry: server.url,
      userAgent: "test",
    });
    expect((await cli(["install"], project, store, reg2)).code).toBe(0);

    // Relax direct range to ^1.0.0 and sync the lock fingerprint to simulate an
    // existing lockfile carrying two compatible versions (1.0.0 and 1.1.0).
    const relaxedManifest = {
      name: "app",
      version: "1.0.0",
      dependencies: {
        shared: "^1.0.0",
        wrap: "^1.0.0",
      },
    };
    const { manifestFingerprint } =
      await import("../src/lockfile/fingerprints.ts");
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify(relaxedManifest),
    );
    const beforeManifest = await readFile(
      path.join(project, "package.json"),
      "utf8",
    );
    const beforeLock = JSON.parse(
      await readFile(path.join(project, "package-lock.json"), "utf8"),
    ) as { zyrk: { manifest: string; nodes: Record<string, unknown> } };
    beforeLock.zyrk.manifest = manifestFingerprint(relaxedManifest);
    await writeFile(
      path.join(project, "package-lock.json"),
      JSON.stringify(beforeLock, null, 2),
    );
    expect(Object.keys(beforeLock.zyrk.nodes).length).toBe(3);

    const checkRes = await cli(
      ["dedupe", "--check", "--json"],
      project,
      store,
      reg2,
    );
    expect(checkRes.code).toBe(1);
    const checkJson = JSON.parse(checkRes.out) as {
      removedDuplicates: number;
      beforeNodes: number;
      afterNodes: number;
    };
    expect(checkJson.removedDuplicates).toBeGreaterThan(0);
    expect(checkJson.afterNodes).toBe(2);

    const applyRes = await cli(["dedupe", "--json"], project, store, reg2);
    expect(applyRes.code).toBe(0);
    const applyJson = JSON.parse(applyRes.out) as {
      removedDuplicates: number;
      afterNodes: number;
    };
    expect(applyJson.removedDuplicates).toBeGreaterThan(0);
    expect(applyJson.afterNodes).toBe(2);
    expect(await readFile(path.join(project, "package.json"), "utf8")).toBe(
      beforeManifest,
    );
  });
});

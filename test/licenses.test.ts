import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { licenseOf } from "../src/commands/licenses.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import { objectPathFor } from "../src/store/objects.ts";
import { readSourceManifest } from "../src/store/manifests.ts";
import { Store } from "../src/store/layout.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubPackage,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

describe("licenseOf", () => {
  it.each([
    [{ license: "MIT" }, "MIT"],
    [{ license: " (MIT OR Apache-2.0) " }, "(MIT OR Apache-2.0)"],
    [{ license: { type: "ISC", url: "https://example.test" } }, "ISC"],
    [{ licenses: [{ type: "MIT" }, { type: "GPL-2.0" }] }, "MIT OR GPL-2.0"],
    [{ licenses: ["BSD-3-Clause"] }, "BSD-3-Clause"],
    [{ licenses: { type: "MIT" } }, "MIT"],
  ])("reads %j as %s", (manifest, expected) => {
    expect(licenseOf(manifest)).toBe(expected);
  });

  it.each([{}, { license: "" }, { license: 5 }, { licenses: [] }, null, "MIT"])(
    "reports %j as unknown rather than guessing",
    (manifest) => {
      expect(licenseOf(manifest)).toBe("UNKNOWN");
    },
  );

  it("neutralizes terminal control sequences from package metadata", () => {
    expect(licenseOf({ license: "MIT\u001b[2J\nfake: line" })).toBe(
      "MIT [2J fake: line",
    );
  });
});

describe("zyrk licenses", () => {
  let root = "";
  let project = "";
  let store: Store;
  let server: StubRegistry;

  const licensed = (
    name: string,
    license: string | undefined,
    deps?: Record<string, string>,
  ): StubPackage => ({
    name,
    versions: [
      {
        version: "1.0.0",
        ...(deps === undefined ? {} : { deps }),
        files: {
          "package.json": {
            data: JSON.stringify({
              name,
              version: "1.0.0",
              ...(license === undefined ? {} : { license }),
              ...(deps === undefined ? {} : { dependencies: deps }),
            }),
          },
          "index.js": { data: `module.exports=${JSON.stringify(name)};` },
        },
      },
    ],
  });

  async function cli(...argv: string[]) {
    let out = "";
    let err = "";
    const registry = new RegistryClient({
      registry: server.url,
      userAgent: "test",
    });
    const code = await runCli({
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
    return { code, out, err };
  }

  async function manifest(directory: string, doc: object): Promise<void> {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "package.json"), JSON.stringify(doc));
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "zyrk-licenses-"));
    project = path.join(root, "app");
    store = await Store.open({ root: path.join(root, "store"), create: true });
    server = await startStubRegistry([
      licensed("alpha", "MIT", { gamma: "1.0.0" }),
      licensed("beta", undefined),
      licensed("gamma", "MIT"),
      licensed("delta", "GPL-3.0-only"),
    ]);
  });

  afterEach(async () => {
    await server.close();
    await rmrfNoFollow(root);
  });

  it("groups the installed closure, including transitive packages", async () => {
    await manifest(project, {
      name: "app",
      version: "1.0.0",
      dependencies: { alpha: "1.0.0", beta: "1.0.0" },
    });
    expect((await cli("install")).code).toBe(0);
    const json = await cli("licenses", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({
      schemaVersion: 1,
      command: "licenses",
      licenses: [
        {
          license: "MIT",
          packages: [
            { name: "alpha", version: "1.0.0" },
            { name: "gamma", version: "1.0.0" },
          ],
        },
        { license: "UNKNOWN", packages: [{ name: "beta", version: "1.0.0" }] },
      ],
    });
    const human = await cli("licenses");
    expect(human.out).toContain("MIT (2)\n  alpha@1.0.0\n  gamma@1.0.0");
    expect(human.out).toContain("UNKNOWN (1)\n  beta@1.0.0");
  });

  it("covers only what is installed when dev dependencies are omitted", async () => {
    await manifest(project, {
      name: "app",
      version: "1.0.0",
      dependencies: { alpha: "1.0.0" },
      devDependencies: { delta: "1.0.0" },
    });
    expect((await cli("install", "--omit=dev")).code).toBe(0);
    const { out } = await cli("licenses");
    expect(out).toContain("MIT (2)");
    expect(out).not.toContain("GPL-3.0-only");
  });

  it("reports one workspace member's closure", async () => {
    await manifest(project, {
      name: "mono",
      version: "1.0.0",
      workspaces: ["packages/*"],
    });
    await manifest(path.join(project, "packages/one"), {
      name: "one",
      version: "1.0.0",
      dependencies: { alpha: "1.0.0" },
    });
    await manifest(path.join(project, "packages/two"), {
      name: "two",
      version: "1.0.0",
      dependencies: { delta: "1.0.0" },
    });
    expect((await cli("install")).code).toBe(0);
    const result = await cli("licenses", "--workspace", "two");
    expect(result.code).toBe(0);
    expect(result.out).toContain("GPL-3.0-only (1)\n  delta@1.0.0");
    expect(result.out).not.toContain("alpha");
  });

  it("refuses to report from a corrupted store object", async () => {
    await manifest(project, {
      name: "app",
      version: "1.0.0",
      dependencies: { delta: "1.0.0" },
    });
    expect((await cli("install")).code).toBe(0);
    const listed = JSON.parse((await cli("list", "--json")).out) as {
      nodes: Array<{ source: string }>;
    };
    const { manifest: source } = await readSourceManifest(
      store,
      listed.nodes[0]!.source,
    );
    const entry = source.entries.find((item) => item.path === "package.json");
    if (entry?.type !== "file") throw new Error("fixture lost package.json");
    const object = objectPathFor(store, entry.objectId);
    await chmod(object, 0o644);
    await writeFile(object, '{"license":"MIT"}');
    const result = await cli("licenses");
    expect(result.code).toBe(1);
    expect(result.err).toContain("ZYRK_STORE_CORRUPT");
  });
});

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import {
  discoverWorkspaces,
  planWorkspaceDependencies,
} from "../src/install/workspaces.ts";
import { Store } from "../src/store/layout.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

let root: string;
let project: string;
let store: Store;
let registry: RegistryClient;
let server: StubRegistry;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zyrk-ws-catalog-"));
  project = path.join(root, "mono");
  await mkdir(path.join(project, "packages/app"), { recursive: true });
  await mkdir(path.join(project, "packages/tool"), { recursive: true });
  await writeFile(
    path.join(project, "package.json"),
    JSON.stringify({
      name: "mono-root",
      version: "1.0.0",
      workspaces: ["packages/*"],
      catalog: {
        sharedlib: "1.0.0",
      },
      catalogs: {
        tools: {
          clihelper: "2.0.0",
        },
      },
    }),
  );
  await writeFile(
    path.join(project, "packages/app/package.json"),
    JSON.stringify({
      name: "@ws/app",
      version: "1.0.0",
      dependencies: { sharedlib: "catalog:" },
      scripts: {
        check: 'node -e "console.log(require(\\"sharedlib\\"))"',
      },
    }),
  );
  await writeFile(
    path.join(project, "packages/tool/package.json"),
    JSON.stringify({
      name: "@ws/tool",
      version: "1.0.0",
      dependencies: {
        sharedlib: "catalog:default",
        clihelper: "catalog:tools",
      },
      scripts: {
        check:
          'node -e "console.log(require(\\"sharedlib\\")+\\":\\"+require(\\"clihelper\\"))"',
      },
    }),
  );
  server = await startStubRegistry([
    {
      name: "sharedlib",
      versions: [
        {
          version: "1.0.0",
          files: { "index.js": { data: 'module.exports="shared-1.0.0";' } },
        },
        {
          version: "1.1.0",
          files: { "index.js": { data: 'module.exports="shared-1.1.0";' } },
        },
      ],
    },
    {
      name: "clihelper",
      versions: [
        {
          version: "2.0.0",
          files: { "index.js": { data: 'module.exports="tool-2.0.0";' } },
        },
      ],
    },
  ]);
  registry = new RegistryClient({ registry: server.url, userAgent: "test" });
  store = await Store.open({ root: path.join(root, "store"), create: true });
});

afterEach(async () => {
  await server.close();
  await rmrfNoFollow(root);
});

async function cli(argv: string[], cwd = project) {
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

describe("workspace catalog: protocol", () => {
  it("installs default and named catalogs across workspace packages and detects catalog drift on frozen install", async () => {
    const install = await cli(["install"]);
    expect(install.code).toBe(0);

    const appCheck = await cli(["run", "--workspace", "@ws/app", "check"]);
    expect(appCheck.code).toBe(0);
    expect(appCheck.out.trim()).toBe("shared-1.0.0");

    const toolCheck = await cli(["run", "--workspace", "@ws/tool", "check"]);
    expect(toolCheck.code).toBe(0);
    expect(toolCheck.out.trim()).toBe("shared-1.0.0:tool-2.0.0");

    const listJson = await cli(["workspaces", "list", "--json"]);
    expect(listJson.code).toBe(0);
    const parsed = JSON.parse(listJson.out) as {
      catalogs: { default: number; named: Record<string, number> };
    };
    expect(parsed.catalogs).toEqual({ default: 1, named: { tools: 1 } });

    // Mutate catalog version in root package.json: --frozen-lockfile must fail.
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "mono-root",
        version: "1.0.0",
        workspaces: ["packages/*"],
        catalog: { sharedlib: "1.1.0" },
        catalogs: { tools: { clihelper: "2.0.0" } },
      }),
    );
    const frozen = await cli(["install", "--frozen-lockfile"]);
    expect(frozen.code).not.toBe(0);
    expect(frozen.err).toContain("ZYRK_LOCK_MISMATCH");
  });

  it("rejects missing catalog entries and nested catalog: indirection", async () => {
    await writeFile(
      path.join(project, "packages/app/package.json"),
      JSON.stringify({
        name: "@ws/app",
        version: "1.0.0",
        dependencies: { missingpkg: "catalog:" },
      }),
    );
    const ws = await discoverWorkspaces(project);
    expect(() => planWorkspaceDependencies(ws)).toThrowError(/not defined/);

    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "mono-root",
        version: "1.0.0",
        workspaces: {
          packages: ["packages/*"],
          catalog: { sharedlib: "catalog:tools" },
        },
      }),
    );
    await expect(discoverWorkspaces(project)).rejects.toThrowError(
      /cannot reference another catalog/,
    );
  });
});

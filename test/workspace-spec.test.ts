import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import {
  parseWorkspaceSpec,
  rewriteWorkspaceSpecForPublish,
} from "../src/install/workspace-spec.ts";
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

let root = "";
let server: StubRegistry | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (root) await rmrfNoFollow(root);
  root = "";
});

describe("workspace: protocol parsing and publish rewriting", () => {
  it("parses ranges, aliases, scoped aliases, and relative paths", () => {
    expect(parseWorkspaceSpec("^1.0.0")).toBeNull();
    expect(parseWorkspaceSpec("workspace:*")).toEqual({
      kind: "range",
      range: "*",
    });
    expect(parseWorkspaceSpec("workspace:^")).toEqual({
      kind: "range",
      range: "^",
    });
    expect(parseWorkspaceSpec("workspace:~")).toEqual({
      kind: "range",
      range: "~",
    });
    expect(parseWorkspaceSpec("workspace:pkg@^1.2.0")).toEqual({
      kind: "range",
      alias: "pkg",
      range: "^1.2.0",
    });
    expect(parseWorkspaceSpec("workspace:@ws/lib@^")).toEqual({
      kind: "range",
      alias: "@ws/lib",
      range: "^",
    });
    expect(parseWorkspaceSpec("workspace:../lib")).toEqual({
      kind: "path",
      relativePath: "../lib",
    });
    expect(parseWorkspaceSpec("workspace:./packages/core")).toEqual({
      kind: "path",
      relativePath: "./packages/core",
    });
  });

  it("rewrites workspace: specs cleanly for registry publishing", () => {
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:*",
        "@ws/lib",
        "2.3.4",
        "@ws/lib",
      ),
    ).toBe("2.3.4");
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:^",
        "@ws/lib",
        "2.3.4",
        "@ws/lib",
      ),
    ).toBe("^2.3.4");
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:~",
        "@ws/lib",
        "2.3.4",
        "@ws/lib",
      ),
    ).toBe("~2.3.4");
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:^2.0.0",
        "@ws/lib",
        "2.3.4",
        "@ws/lib",
      ),
    ).toBe("^2.0.0");
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:@ws/lib@^",
        "@ws/lib",
        "2.3.4",
        "my-lib",
      ),
    ).toBe("npm:@ws/lib@^2.3.4");
    expect(
      rewriteWorkspaceSpecForPublish(
        "workspace:../lib",
        "@ws/lib",
        "2.3.4",
        "rel-lib",
      ),
    ).toBe("npm:@ws/lib@2.3.4");
  });

  it("installs aliased and relative-path workspace: specs and rejects escapes or unsatisfied ranges", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "zyrk-ws-spec-"));
    const project = path.join(root, "mono");
    await mkdir(path.join(project, "packages/lib"), { recursive: true });
    await mkdir(path.join(project, "packages/app"), { recursive: true });
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({
        name: "mono-root",
        version: "1.0.0",
        workspaces: ["packages/*"],
      }),
    );
    await writeFile(
      path.join(project, "packages/lib/package.json"),
      JSON.stringify({
        name: "@ws/lib",
        version: "1.4.0",
      }),
    );
    await writeFile(
      path.join(project, "packages/lib/index.js"),
      'module.exports = "live-ws-lib-1.4.0";',
    );
    await writeFile(
      path.join(project, "packages/app/package.json"),
      JSON.stringify({
        name: "@ws/app",
        version: "1.0.0",
        dependencies: {
          "my-lib": "workspace:@ws/lib@^",
          "rel-lib": "workspace:../lib",
        },
        scripts: {
          check:
            'node -e "console.log(require(\\"my-lib\\")+\\"|\\"+require(\\"rel-lib\\"))"',
        },
      }),
    );

    server = await startStubRegistry([]);
    const registry = new RegistryClient({
      registry: server.url,
      userAgent: "test",
    });
    const store = await Store.open({
      root: path.join(root, "store"),
      create: true,
    });
    const env = {
      ...process.env,
      ZYRK_STORE_DIR: store.root,
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    const run = async (argv: string[]) => {
      let out = "";
      let err = "";
      const code = await runCli({
        argv,
        cwd: project,
        env,
        tools: async () => ({ store, registry }),
        stdout: { write: (s) => (out += s) },
        stderr: { write: (s) => (err += s) },
      });
      return { code, out, err };
    };

    expect((await run(["install"])).code).toBe(0);
    const check = await run(["run", "--workspace", "@ws/app", "check"]);
    expect(check.code).toBe(0);
    expect(check.out.trim()).toBe("live-ws-lib-1.4.0|live-ws-lib-1.4.0");

    // Escaping path must be rejected.
    await writeFile(
      path.join(project, "packages/app/package.json"),
      JSON.stringify({
        name: "@ws/app",
        version: "1.0.0",
        dependencies: { escaped: "workspace:../../outside" },
      }),
    );
    const escapedProject = await discoverWorkspaces(project);
    expect(() => planWorkspaceDependencies(escapedProject)).toThrowError(
      /not a discovered workspace package/,
    );

    // Unsatisfied aliased range must be rejected.
    await writeFile(
      path.join(project, "packages/app/package.json"),
      JSON.stringify({
        name: "@ws/app",
        version: "1.0.0",
        dependencies: { "my-lib": "workspace:@ws/lib@^9.0.0" },
      }),
    );
    const badRangeProject = await discoverWorkspaces(project);
    expect(() => planWorkspaceDependencies(badRangeProject)).toThrowError(
      /unsatisfied workspace reference/,
    );
  });
});

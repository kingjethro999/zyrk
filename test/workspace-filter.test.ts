import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.ts";
import { RegistryClient } from "../src/fetch/registry.ts";
import {
  discoverWorkspaces,
  filterWorkspaceImporters,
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
  root = await mkdtemp(path.join(os.tmpdir(), "zyrk-ws-filter-"));
  project = path.join(root, "mono");
  for (const dir of [
    "packages/core",
    "packages/mid",
    "packages/app",
    "packages/legacy",
  ]) {
    await mkdir(path.join(project, dir), { recursive: true });
  }
  await writeFile(
    path.join(project, "package.json"),
    JSON.stringify({
      name: "mono-root",
      version: "1.0.0",
      workspaces: ["packages/*"],
    }),
  );
  await writeFile(
    path.join(project, "packages/core/package.json"),
    JSON.stringify({
      name: "@ws/core",
      version: "1.0.0",
      scripts: {
        ping: 'node -e "console.log(\\"core-ok\\")"',
        check: 'node -e "console.log(\\"ok\\")"',
      },
    }),
  );
  await writeFile(
    path.join(project, "packages/mid/package.json"),
    JSON.stringify({
      name: "@ws/mid",
      version: "1.0.0",
      dependencies: { "@ws/core": "workspace:*" },
      scripts: {
        ping: 'node -e "console.log(\\"mid-ok\\")"',
      },
    }),
  );
  await writeFile(
    path.join(project, "packages/app/package.json"),
    JSON.stringify({
      name: "@ws/app",
      version: "1.0.0",
      dependencies: { "@ws/mid": "workspace:*" },
      scripts: {
        ping: 'node -e "console.log(\\"app-ok\\")"',
        fail: 'node -e "console.error(\\"boom\\");process.exit(3)"',
      },
    }),
  );
  await writeFile(
    path.join(project, "packages/legacy/package.json"),
    JSON.stringify({
      name: "legacy",
      version: "0.1.0",
      scripts: {
        ping: 'node -e "console.log(\\"legacy-ok\\")"',
      },
    }),
  );
  server = await startStubRegistry([]);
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

describe("workspace filtering and monorepo CLI", () => {
  it("supports exact, glob, dependency closure, dependent closure, both, negation, and rejects empty patterns", async () => {
    const ws = await discoverWorkspaces(project);
    const plan = planWorkspaceDependencies(ws);
    const names = (filters: string[]) =>
      filterWorkspaceImporters(ws, plan, filters).map((i) => i.manifest.name);

    expect(names(["@ws/mid"])).toEqual(["@ws/mid"]);
    expect(names(["packages/legacy"])).toEqual(["legacy"]);
    expect(names(["@ws/*"])).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);
    expect(names(["@ws/app..."])).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);
    expect(names(["...@ws/core"])).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);
    expect(names(["...@ws/mid..."])).toEqual([
      "@ws/core",
      "@ws/mid",
      "@ws/app",
    ]);
    expect(names(["!legacy"])).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);
    expect(names(["@ws/*", "!@ws/mid"])).toEqual(["@ws/core", "@ws/app"]);
    expect(() => names(["!"])).toThrowError(/must name a package/);
    expect(() => names(["..."])).toThrowError(/must name a package/);
  });

  it("lists workspace packages in human and JSON output without leaking host paths", async () => {
    const human = await cli(["workspaces", "list"]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("@ws/core@1.0.0  (packages/core)");
    expect(human.out).toContain(
      "@ws/mid@1.0.0  (packages/mid)  deps: @ws/core  scripts: 1",
    );
    expect(human.out).toContain("legacy@0.1.0  (packages/legacy)");
    expect(human.out).not.toContain(root);

    const jsonRes = await cli(["workspaces", "--json"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.out).not.toContain(root);
    const parsed = JSON.parse(jsonRes.out) as {
      status: string;
      root: string;
      workspaces: Array<{
        name: string;
        path: string;
        localDependencies: string[];
        scripts: number;
      }>;
    };
    expect(parsed.status).toBe("ok");
    expect(parsed.root).toBe(".");
    expect(parsed.workspaces.map((w) => w.name)).toEqual([
      "@ws/app",
      "@ws/core",
      "legacy",
      "@ws/mid",
    ]);
    expect(
      parsed.workspaces.find((w) => w.name === "@ws/app")?.localDependencies,
    ).toEqual(["@ws/mid"]);
  });

  it("runs filtered and parallel scripts with prefixed lines and propagates failures", async () => {
    expect((await cli(["install"])).code).toBe(0);

    const seq = await cli(["run", "--filter", "@ws/mid...", "ping"]);
    expect(seq.code).toBe(0);
    expect(seq.out.indexOf("core-ok")).toBeLessThan(seq.out.indexOf("mid-ok"));
    expect(seq.out).not.toContain("app-ok");

    const par = await cli([
      "run",
      "--filter",
      "@ws/*",
      "--filter",
      "!@ws/mid",
      "--parallel",
      "ping",
    ]);
    expect(par.code).toBe(0);
    expect(par.out).toContain("[@ws/core] core-ok");
    expect(par.out).toContain("[@ws/app] app-ok");
    expect(par.out).not.toContain("mid-ok");

    const failed = await cli([
      "run",
      "--filter",
      "@ws/app",
      "--parallel",
      "fail",
    ]);
    expect(failed.code).toBe(3);
    expect(failed.err).toContain("[@ws/app] boom");
  });

  it("rejects conflicting --workspace + --filter and standalone --parallel", async () => {
    const conflict = await cli([
      "run",
      "--workspace",
      "@ws/app",
      "--filter",
      "@ws/*",
      "ping",
    ]);
    expect(conflict.code).not.toBe(0);
    expect(conflict.err).toContain("ZYRK_USAGE");

    const bareParallel = await cli(["run", "--parallel", "ping"]);
    expect(bareParallel.code).not.toBe(0);
    expect(bareParallel.err).toContain("ZYRK_USAGE");
  });

  it("supports exclude-self (^), directory selectors ({dir}, ./path), changed-ref seam, prod-only edges, and rejects unsafe git refs", async () => {
    await mkdir(path.join(project, "packages/devtool"), { recursive: true });
    await writeFile(
      path.join(project, "packages/devtool/package.json"),
      JSON.stringify({
        name: "@ws/devtool",
        version: "1.0.0",
        devDependencies: { "@ws/core": "workspace:*" },
        scripts: { ping: 'node -e "console.log(\\"devtool-ok\\")"' },
      }),
    );
    const ws = await discoverWorkspaces(project);
    const plan = planWorkspaceDependencies(ws);
    const names = (
      filters: string[],
      opts?: Parameters<typeof filterWorkspaceImporters>[3],
    ) =>
      filterWorkspaceImporters(ws, plan, filters, opts).map(
        (i) => i.manifest.name,
      );

    // Exclude-self traversals
    expect(names(["@ws/app^..."])).toEqual(["@ws/core", "@ws/mid"]);
    expect(names(["...^@ws/core"])).toEqual([
      "@ws/devtool",
      "@ws/mid",
      "@ws/app",
    ]);
    expect(names(["...^@ws/mid^..."])).toEqual(["@ws/core", "@ws/app"]);

    // prodOnly excludes devDependencies edges
    expect(names(["...@ws/core"], { prodOnly: true })).toEqual([
      "@ws/core",
      "@ws/mid",
      "@ws/app",
    ]);

    // Directory selectors from root and nested cwd
    expect(names(["{packages/app}"])).toEqual(["@ws/app"]);
    expect(
      names(["{packages/*}", "!{packages/legacy}", "!{packages/devtool}"]),
    ).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);
    expect(names(["...{packages/core}"], { prodOnly: true })).toEqual([
      "@ws/core",
      "@ws/mid",
      "@ws/app",
    ]);
    expect(names(["./mid"], { cwd: path.join(project, "packages") })).toEqual([
      "@ws/mid",
    ]);
    expect(
      names(["../core"], { cwd: path.join(project, "packages/app") }),
    ).toEqual(["@ws/core"]);

    // Changed-files seam
    const seam = () => ["packages/core/index.js"];
    expect(names(["[HEAD~1]"], { changedFiles: seam })).toEqual(["@ws/core"]);
    expect(
      names(["...[HEAD~1]"], { changedFiles: seam, prodOnly: true }),
    ).toEqual(["@ws/core", "@ws/mid", "@ws/app"]);

    // Option-injection defense on git refs
    expect(() => names(["[--exec=id]"])).toThrowError(
      /Unsafe or empty git ref/,
    );
    expect(() => names(["[]"])).toThrowError(/Unsafe or empty git ref/);
  });

  it("resolves real git ref changes via --filter ...[HEAD~1] and honors --filter-prod on CLI", async () => {
    await mkdir(path.join(project, "packages/devtool"), { recursive: true });
    await writeFile(
      path.join(project, "packages/devtool/package.json"),
      JSON.stringify({
        name: "@ws/devtool",
        version: "1.0.0",
        devDependencies: { "@ws/core": "workspace:*" },
        scripts: { ping: 'node -e "console.log(\\"devtool-ok\\")"' },
      }),
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: project,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdio: "pipe",
      });
    git("init");
    git("add", ".");
    git("commit", "-m", "initial");
    await writeFile(
      path.join(project, "packages/core/changed.txt"),
      "change\n",
    );
    git("add", ".");
    git("commit", "-m", "touch core");

    expect((await cli(["install"])).code).toBe(0);

    const allDependents = await cli(["run", "--filter", "...[HEAD~1]", "ping"]);
    expect(allDependents.code).toBe(0);
    expect(allDependents.out).toContain("core-ok");
    expect(allDependents.out).toContain("mid-ok");
    expect(allDependents.out).toContain("app-ok");
    expect(allDependents.out).toContain("devtool-ok");
    expect(allDependents.out).not.toContain("legacy-ok");

    const prodOnly = await cli(["run", "--filter-prod", "...[HEAD~1]", "ping"]);
    expect(prodOnly.code).toBe(0);
    expect(prodOnly.out).toContain("core-ok");
    expect(prodOnly.out).toContain("mid-ok");
    expect(prodOnly.out).toContain("app-ok");
    expect(prodOnly.out).not.toContain("devtool-ok");
  });
});

import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RegistryClient } from "../src/fetch/registry.ts";
import { installProject } from "../src/install/run.ts";
import { openStoreDb } from "../src/store/db.ts";
import { Store } from "../src/store/layout.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";
import {
  startStubRegistry,
  type StubRegistry,
} from "./helpers/registry-stub.ts";

let root: string, project: string, store: Store, server: StubRegistry;
const pkg = (name: string, deps?: Record<string, string>, build?: string) => ({
  name,
  versions: [
    {
      version: "1.0.0",
      files: {
        "index.js": { data: `module.exports=${JSON.stringify(name)};` },
      },
      ...(deps ? { deps } : {}),
      ...(build ? { scripts: { install: build } } : {}),
    },
  ],
});

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zyrk-partial-private-"));
  project = path.join(root, "project");
  await mkdir(project);
  // app -> builder (has an install script) -> util; plain is unrelated.
  server = await startStubRegistry([
    pkg("app", { builder: "1.0.0" }),
    pkg(
      "builder",
      { util: "1.0.0" },
      `node -e "require('fs').writeFileSync('built.txt','ok')"`,
    ),
    pkg("util"),
    pkg("plain"),
  ]);
  store = await Store.open({ root: path.join(root, "store"), create: true });
  await writeFile(
    path.join(project, "package.json"),
    JSON.stringify({ dependencies: { app: "1.0.0", plain: "1.0.0" } }),
  );
});
afterEach(async () => {
  await server.close();
  await rmrfNoFollow(root);
});

const install = (extra: Partial<Parameters<typeof installProject>[0]> = {}) =>
  installProject({
    projectDir: project,
    store,
    registry: new RegistryClient({ registry: server.url, userAgent: "test" }),
    ...extra,
  });
const where = async (...segments: string[]) =>
  await realpath(path.join(project, "node_modules", ...segments));
const generations = () =>
  readdir(path.join(project, ".zyrk-local", "generations"));

async function approveAndBuild() {
  await install({ reviewBuilds: true, approveBuilds: ["builder"] });
  return await install();
}

it("copies only built packages and their dependents, and links the rest to the shared store", async () => {
  const result = await approveAndBuild();
  expect(result.readiness).toBe("ready");
  const privateRoot = path.join(project, ".zyrk-local", "generations");
  const app = await where("app");
  const builder = await realpath(path.join(app, "..", "builder"));
  expect(app.startsWith(privateRoot)).toBe(true);
  expect(builder.startsWith(privateRoot)).toBe(true);
  expect(await readFile(path.join(builder, "built.txt"), "utf8")).toBe("ok");
  // A build may write into its own dependencies, so they are copied too.
  const util = await realpath(path.join(builder, "..", "util"));
  expect(util.startsWith(privateRoot)).toBe(true);
  // Neither above nor below a build: stays shared.
  const plain = await where("plain");
  expect(plain.startsWith(store.root)).toBe(true);
  expect(result.warnings).toContain(
    "Using private copies of 3 of 4 packages for builds, patches, or mutable packages; builds run in their copies and the rest link to the shared store.",
  );
  // The build never wrote into the shared copy.
  const db = openStoreDb(store.paths.dbFile);
  try {
    const shared = db
      .prepare(
        "SELECT ri.path FROM realization_instances ri WHERE ri.path LIKE ?",
      )
      .all(`${store.root}%`)
      .map((row) => String(row.path));
    for (const directory of shared)
      await expect(
        readFile(path.join(directory, "node_modules/builder/built.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    db.close();
  }
});

it("describes a fully copied graph without claiming shared links remain", async () => {
  await writeFile(
    path.join(project, "package.json"),
    JSON.stringify({ dependencies: { app: "1.0.0" } }),
  );
  const result = await approveAndBuild();
  expect(result.warnings).toContain(
    "Using private copies of all 3 packages for builds, patches, or mutable packages; builds run in their copies.",
  );
});

it("removes superseded private generations but keeps one a session still leases", async () => {
  await approveAndBuild();
  const [first] = await generations();
  expect(first).toBeDefined();
  // A running zyrk session holds a lease on the current generation.
  const db = openStoreDb(store.paths.dbFile);
  try {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO leases VALUES (?, ?, ?, ?, ?, 'active', ?, ?)").run(
      "lease1_test",
      process.pid,
      "start",
      os.hostname(),
      JSON.stringify({ generationId: first }),
      now,
      now,
    );
  } finally {
    db.close();
  }
  const kept = await install({ rebuild: true });
  expect(kept.warnings.join("\n")).toMatch(
    /1 superseded private generation is kept while a running zyrk session uses it/,
  );
  expect((await generations()).sort()).toEqual(
    [first, kept.generationId].sort(),
  );
  const release = openStoreDb(store.paths.dbFile);
  try {
    release.prepare("UPDATE leases SET state='released'").run();
  } finally {
    release.close();
  }
  const next = await install({ rebuild: true });
  expect(await generations()).toEqual([next.generationId]);
  const check = openStoreDb(store.paths.dbFile);
  try {
    const states = check
      .prepare("SELECT generation_id,state FROM generations")
      .all() as Array<{ generation_id: string; state: string }>;
    expect(states.find((g) => g.generation_id === first)?.state).toBe(
      "abandoned",
    );
    expect(
      states.find((g) => g.generation_id === next.generationId)?.state,
    ).toBe("active");
  } finally {
    check.close();
  }
});

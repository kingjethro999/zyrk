import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runProjectCommand } from "../src/commands/project.ts";
import {
  computeExecutionWaves,
  runWorkspaceSchedule,
} from "../src/commands/workspace-scheduler.ts";
import type {
  WorkspaceImporter,
  WorkspaceImporterPlan,
} from "../src/install/workspaces.ts";
import { rmrfNoFollow } from "../src/util/fsx.ts";

let root = "";

afterEach(async () => {
  if (root) await rmrfNoFollow(root);
  root = "";
});

function makeMember(id: string, name: string): WorkspaceImporter {
  return {
    id,
    directory: `/ws/${id}`,
    source: { kind: "live-directory", projectContext: "ctx", importer: id },
    manifest: { name, version: "1.0.0" },
  };
}

function makePlan(
  members: readonly WorkspaceImporter[],
  edges: Record<string, string[]>,
): WorkspaceImporterPlan[] {
  return members.map((importer) => ({
    importer,
    dependencies: (edges[importer.id] ?? []).map((target) => ({
      name: target,
      spec: "workspace:*",
      kind: "prod" as const,
      selection: { kind: "local" as const, importer: target },
    })),
  }));
}

describe("workspace topological parallel scheduler", () => {
  it("orders upstream dependencies before downstream dependents and overlaps siblings", async () => {
    const core = makeMember("packages/core", "@ws/core");
    const ui = makeMember("packages/ui", "@ws/ui");
    const utils = makeMember("packages/utils", "@ws/utils");
    const app = makeMember("packages/app", "@ws/app");
    const selected = [app, ui, utils, core];
    const plan = makePlan(selected, {
      "packages/app": ["packages/ui", "packages/utils"],
      "packages/ui": ["packages/core"],
      "packages/utils": ["packages/core"],
    });

    const waves = computeExecutionWaves(selected, plan, true);
    expect(waves.map((w) => w.map((m) => m.manifest.name))).toEqual([
      ["@ws/core"],
      ["@ws/ui", "@ws/utils"],
      ["@ws/app"],
    ]);

    const events: string[] = [];
    const active = new Set<string>();
    let maxOverlap = 0;
    const code = await runWorkspaceSchedule({
      selected,
      plan,
      concurrency: 4,
      topological: true,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      runMember: async (member) => {
        const name = member.manifest.name!;
        events.push(`start:${name}`);
        active.add(name);
        maxOverlap = Math.max(maxOverlap, active.size);
        await new Promise((r) => setTimeout(r, name === "@ws/core" ? 15 : 25));
        active.delete(name);
        events.push(`end:${name}`);
        return { exitCode: 0 };
      },
    });
    expect(code).toBe(0);
    expect(maxOverlap).toBe(2);
    expect(events.indexOf("end:@ws/core")).toBeLessThan(
      events.indexOf("start:@ws/ui"),
    );
    expect(events.indexOf("end:@ws/core")).toBeLessThan(
      events.indexOf("start:@ws/utils"),
    );
    expect(events.indexOf("end:@ws/ui")).toBeLessThan(
      events.indexOf("start:@ws/app"),
    );
    expect(events.indexOf("end:@ws/utils")).toBeLessThan(
      events.indexOf("start:@ws/app"),
    );
  });

  it("allows flat parallelism when topological is false", async () => {
    const core = makeMember("packages/core", "@ws/core");
    const app = makeMember("packages/app", "@ws/app");
    const selected = [app, core];
    const plan = makePlan(selected, { "packages/app": ["packages/core"] });
    expect(
      computeExecutionWaves(selected, plan, false).map((w) => w.length),
    ).toEqual([2]);

    const active = new Set<string>();
    let maxOverlap = 0;
    const code = await runWorkspaceSchedule({
      selected,
      plan,
      concurrency: 2,
      topological: false,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      runMember: async (member) => {
        active.add(member.id);
        maxOverlap = Math.max(maxOverlap, active.size);
        await new Promise((r) => setTimeout(r, 25));
        active.delete(member.id);
        return { exitCode: 0 };
      },
    });
    expect(code).toBe(0);
    expect(maxOverlap).toBe(2);
  });

  it("honors bail vs no-bail and records TTY completion summary", async () => {
    const a = makeMember("packages/a", "@ws/a");
    const b = makeMember("packages/b", "@ws/b");
    const c = makeMember("packages/c", "@ws/c");
    const selected = [a, b, c];
    const plan = makePlan(selected, {});

    const bailed: string[] = [];
    const bailCode = await runWorkspaceSchedule({
      selected,
      plan,
      concurrency: 1,
      bail: true,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      runMember: async (member) => {
        bailed.push(member.manifest.name!);
        return { exitCode: member.id === "packages/a" ? 2 : 0 };
      },
    });
    expect(bailCode).toBe(2);
    expect(bailed).toEqual(["@ws/a"]);

    const noBailed: string[] = [];
    let err = "";
    const noBailCode = await runWorkspaceSchedule({
      selected,
      plan,
      concurrency: 1,
      bail: false,
      style: { isTTY: true, color: false },
      stdout: { write: () => {} },
      stderr: {
        write: (s) => {
          err += s;
        },
      },
      runMember: async (member) => {
        noBailed.push(member.manifest.name!);
        if (member.id === "packages/c") return { exitCode: 0, skipped: true };
        return { exitCode: member.id === "packages/a" ? 3 : 0 };
      },
    });
    expect(noBailCode).toBe(3);
    expect(noBailed).toEqual(["@ws/a", "@ws/b", "@ws/c"]);
    expect(err).toContain("✓ 1 succeeded");
    expect(err).toContain("✖ 1 failed");
    expect(err).toContain("· 1 skipped");
  });

  it("keeps aggregated output contiguous and sanitizes terminal control escapes", async () => {
    const a = makeMember("packages/a", "@ws/a");
    const b = makeMember("packages/b", "@ws/b");
    const selected = [a, b];
    const plan = makePlan(selected, {});
    let out = "";
    const code = await runWorkspaceSchedule({
      selected,
      plan,
      concurrency: 2,
      aggregateOutput: true,
      style: { isTTY: true, color: false },
      stdout: {
        write: (s) => {
          out += s;
        },
      },
      stderr: { write: () => {} },
      runMember: async (member, streams) => {
        streams.stdout.write("line1\u001b]0;evil\u0007\u001b[2J\n");
        await new Promise((r) =>
          setTimeout(r, member.id === "packages/a" ? 20 : 5),
        );
        streams.stdout.write("\u001b[32mline2\u001b[0m\n");
        return { exitCode: 0 };
      },
    });
    expect(code).toBe(0);
    expect(out).not.toContain("\u001b]0;evil");
    expect(out).not.toContain("\u001b[2J");
    expect(out).toContain("\u001b[32mline2\u001b[0m");
    const lines = out.trim().split("\n");
    expect(lines).toEqual([
      "[@ws/b] line1",
      "[@ws/b] \u001b[32mline2\u001b[0m",
      "[@ws/a] line1",
      "[@ws/a] \u001b[32mline2\u001b[0m",
    ]);
  });

  it("supports dry-run wave preview, --if-present, and validates concurrency via runProjectCommand", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "zyrk-ws-sched-"));
    await mkdir(path.join(root, "packages/core"), { recursive: true });
    await mkdir(path.join(root, "packages/app"), { recursive: true });
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "ws",
        version: "0.0.0",
        private: true,
        workspaces: ["packages/*"],
      }),
    );
    await writeFile(
      path.join(root, "packages/core/package.json"),
      JSON.stringify({ name: "@ws/core", version: "1.0.0", scripts: {} }),
    );
    await writeFile(
      path.join(root, "packages/app/package.json"),
      JSON.stringify({
        name: "@ws/app",
        version: "1.0.0",
        dependencies: { "@ws/core": "workspace:*" },
        scripts: { build: "echo ok" },
      }),
    );

    let out = "";
    const code = await runProjectCommand({
      command: "run",
      args: ["--recursive", "--dry-run", "-j", "1", "build"],
      cwd: root,
      env: { ...process.env },
      stdout: {
        write: (s) => {
          out += s;
        },
      },
      stderr: { write: () => {} },
    });
    expect(code).toBe(0);
    expect(out).toBe(
      "Wave 1 (1 package): @ws/core\nWave 2 (1 package): @ws/app\n",
    );

    await expect(
      runProjectCommand({
        command: "run",
        args: ["--recursive", "-j", "0", "build"],
        cwd: root,
        env: { ...process.env },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      }),
    ).rejects.toMatchObject({ code: "ZYRK_USAGE" });
  });
});

/** Project inspection and explicit execution dispatcher (SPEC 12.2, 18.3.1, D-1). */
import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import { findProjectBoundary } from "../config/paths.ts";
import { packageName } from "../install/lock.ts";
import {
  discoverWorkspaces,
  filterWorkspaceImporters,
  findWorkspaceRoot,
  planWorkspaceDependencies,
  selectWorkspaceImporters,
  workspaceScriptOrder,
  type WorkspaceFilterInput,
} from "../install/workspaces.ts";
import { PROJECT_STATE_DIR } from "../project/projection.ts";
import { acquireLock } from "../util/locks.ts";
import { reportLicenses } from "./licenses.ts";
import { prepareProjectExecution, runLeasedSession } from "./project-exec.ts";
import { runWorkspaceSchedule } from "./workspace-scheduler.ts";
import {
  doctor,
  fail,
  inspectProject,
  json,
  load,
  object,
  type Obj,
  type ProjectCommandOptions,
} from "./project-inspect.ts";

export type { ProjectCommandOptions };

function parseConcurrency(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw fail(
      "ZYRK_USAGE",
      `Invalid workspace concurrency "${raw}"; provide a positive integer.`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw fail(
      "ZYRK_USAGE",
      `Invalid workspace concurrency "${raw}"; provide a positive integer.`,
    );
  }
  return value;
}

export async function runProjectCommand(
  options: ProjectCommandOptions,
): Promise<number> {
  const selectors: string[] = [];
  const filters: WorkspaceFilterInput[] = [];
  let recursive = false,
    parallel = false,
    topological = true,
    ifPresent = false,
    bail = true,
    aggregateOutput = false,
    dryRun = false,
    concurrency: number | undefined,
    consumed = 0;
  while (consumed < options.args.length) {
    const arg = options.args[consumed]!;
    if (arg === "--workspace" || arg === "-w") {
      const selector = options.args[consumed + 1];
      if (!selector || selector.startsWith("-"))
        throw fail(
          "ZYRK_USAGE",
          "Select an exact workspace name or path after --workspace.",
        );
      selectors.push(selector);
      consumed += 2;
    } else if (arg.startsWith("--workspace=")) {
      const selector = arg.slice(12);
      if (!selector)
        throw fail(
          "ZYRK_USAGE",
          "Select an exact workspace name or path after --workspace=.",
        );
      selectors.push(selector);
      consumed++;
    } else if (arg === "--filter" || arg === "-F") {
      const pattern = options.args[consumed + 1];
      if (!pattern)
        throw fail(
          "ZYRK_USAGE",
          "Provide a workspace filter pattern after --filter.",
        );
      filters.push({ raw: pattern });
      consumed += 2;
    } else if (arg.startsWith("--filter=")) {
      const pattern = arg.slice(9);
      if (!pattern)
        throw fail(
          "ZYRK_USAGE",
          "Provide a workspace filter pattern after --filter=.",
        );
      filters.push({ raw: pattern });
      consumed++;
    } else if (arg === "--filter-prod") {
      const pattern = options.args[consumed + 1];
      if (!pattern)
        throw fail(
          "ZYRK_USAGE",
          "Provide a workspace filter pattern after --filter-prod.",
        );
      filters.push({ raw: pattern, prodOnly: true });
      consumed += 2;
    } else if (arg.startsWith("--filter-prod=")) {
      const pattern = arg.slice(14);
      if (!pattern)
        throw fail(
          "ZYRK_USAGE",
          "Provide a workspace filter pattern after --filter-prod=.",
        );
      filters.push({ raw: pattern, prodOnly: true });
      consumed++;
    } else if (arg === "-j" || arg === "--workspace-concurrency") {
      const raw = options.args[consumed + 1];
      if (raw === undefined)
        throw fail("ZYRK_USAGE", `Provide a positive integer after ${arg}.`);
      concurrency = parseConcurrency(raw);
      consumed += 2;
    } else if (arg.startsWith("--workspace-concurrency=")) {
      concurrency = parseConcurrency(arg.slice(24));
      consumed++;
    } else if (arg === "--recursive" || arg === "-r") {
      recursive = true;
      consumed++;
    } else if (arg === "--parallel") {
      parallel = true;
      consumed++;
    } else if (arg === "--no-topological") {
      topological = false;
      consumed++;
    } else if (arg === "--if-present") {
      ifPresent = true;
      consumed++;
    } else if (arg === "--no-bail") {
      bail = false;
      consumed++;
    } else if (arg === "--aggregate-output") {
      aggregateOutput = true;
      consumed++;
    } else if (arg === "--dry-run") {
      dryRun = true;
      consumed++;
    } else break;
  }
  const hasSchedulerFlags =
    parallel ||
    concurrency !== undefined ||
    !topological ||
    ifPresent ||
    !bail ||
    aggregateOutput ||
    dryRun;
  if (consumed) {
    if (selectors.length && filters.length)
      throw fail(
        "ZYRK_USAGE",
        "Cannot combine --workspace with --filter; use one selection mode.",
      );
    if (hasSchedulerFlags && !recursive && !filters.length && !selectors.length)
      throw fail(
        "ZYRK_USAGE",
        "Use workspace scheduling flags together with --recursive, --filter, or --workspace.",
      );
    const root = await findWorkspaceRoot(options.cwd);
    if (!root || (recursive && selectors.length))
      throw fail(
        "ZYRK_USAGE",
        "Use --workspace, --filter, or --recursive inside a workspace.",
      );
    const workspace = await discoverWorkspaces(root);
    const workspacePlan = planWorkspaceDependencies(workspace);
    let selected;
    if (filters.length) {
      selected = filterWorkspaceImporters(workspace, workspacePlan, filters, {
        cwd: options.cwd,
      });
    } else if (recursive) {
      const nonRoot = workspace.importers.filter((item) => item.id !== ".");
      const order = workspaceScriptOrder(workspacePlan);
      selected = order.flatMap((id) =>
        nonRoot.filter((item) => item.id === id),
      );
    } else {
      selected = selectWorkspaceImporters(workspace, selectors);
    }
    if (!selected.length)
      throw fail("ZYRK_USAGE", "No workspace importers were selected.");
    const executingOuter =
      options.command === "run" || options.command === "exec";
    if (!dryRun) {
      const control = await lstat(path.join(root, PROJECT_STATE_DIR)).catch(
        () => null,
      );
      if (!control?.isDirectory() || control.isSymbolicLink())
        throw fail(
          "ZYRK_STORE_CORRUPT",
          "Install the workspace before executing or inspecting its importers.",
        );
    }
    const outer = executingOuter
      ? undefined
      : await acquireLock(path.join(root, PROJECT_STATE_DIR, "project.lock"), {
          name: "workspace operation",
        });
    try {
      if (hasSchedulerFlags && executingOuter) {
        const tail = options.args.slice(consumed);
        const scriptName = options.command === "run" ? tail[0] : undefined;
        const style = {
          isTTY: options.stderr.isTTY === true,
          color:
            options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
        };
        return await runWorkspaceSchedule({
          selected,
          plan: workspacePlan,
          ...(concurrency !== undefined ? { concurrency } : {}),
          topological,
          bail,
          aggregateOutput,
          dryRun,
          style,
          stdout: options.stdout,
          stderr: options.stderr,
          runMember: async (member, streams) => {
            if (ifPresent && options.command === "run" && scriptName) {
              const scripts = member.manifest.scripts;
              if (
                !scripts ||
                !Object.hasOwn(scripts, scriptName) ||
                typeof scripts[scriptName] !== "string"
              ) {
                return { exitCode: 0, skipped: true };
              }
            }
            const exitCode = await runProjectCommand({
              ...options,
              cwd: member.directory,
              initialCwd: options.initialCwd ?? options.cwd,
              args: tail,
              stdout: streams.stdout,
              stderr: streams.stderr,
            });
            return { exitCode };
          },
        });
      }
      const results: unknown[] = [];
      for (const member of selected) {
        let captured = "";
        const inspecting = !executingOuter;
        const code = await runProjectCommand({
          ...options,
          cwd: member.directory,
          initialCwd: options.initialCwd ?? options.cwd,
          args: options.args.slice(consumed),
          workspaceLockHeld: !executingOuter,
          ...(options.json && inspecting
            ? {
                stdout: {
                  write: (value: string) => {
                    captured += value;
                  },
                },
              }
            : {}),
        });
        if (options.json && inspecting)
          results.push({
            workspace: member.id,
            ...(JSON.parse(captured) as Obj),
          });
        if (code !== 0) return code;
      }
      if (results.length)
        options.stdout.write(
          JSON.stringify({
            schemaVersion: 1,
            command: options.command,
            workspaces: results,
          }) + "\n",
        );
      return 0;
    } finally {
      await outer?.release();
    }
  }
  const boundary = await findProjectBoundary(options.cwd);
  if (!boundary)
    throw fail("ZYRK_MANIFEST_INVALID", "Cannot find a project package.json.");
  const project = await realpath(boundary);
  const manifest = await json(path.join(project, "package.json"));
  if (!object(manifest))
    throw fail(
      "ZYRK_MANIFEST_INVALID",
      "Project package.json must be an object.",
    );
  const executing = options.command === "run" || options.command === "exec";
  if (
    (!executing && options.command !== "why" && options.args.length !== 0) ||
    (options.command === "why" &&
      (options.args.length !== 1 || !packageName(options.args[0] ?? "")))
  )
    throw fail("ZYRK_USAGE", "Invalid project command arguments.");
  if (executing && !options.args[0])
    throw fail(
      "ZYRK_USAGE",
      "Select a project script or installed executable.",
    );
  const coordinationRoot = (await findWorkspaceRoot(project)) ?? project;
  const control = await lstat(
    path.join(coordinationRoot, PROJECT_STATE_DIR),
  ).catch(() => null);
  if (control && (!control.isDirectory() || control.isSymbolicLink()))
    throw fail(
      "ZYRK_STORE_CORRUPT",
      "Project control directory is not a real directory.",
    );
  let held = options.workspaceLockHeld
    ? undefined
    : await acquireLock(
        path.join(coordinationRoot, PROJECT_STATE_DIR, "project.lock"),
        { name: "project execution or inspection" },
      );
  try {
    if (options.command === "doctor")
      return await doctor(options, project, manifest);
    const { state, extension } = await load(project);
    if (options.command === "list" || options.command === "why")
      return await inspectProject(options, state, extension);
    if (options.command === "licenses")
      return await reportLicenses(options, state, extension);
    if (!executing) throw fail("ZYRK_USAGE", "Unknown project command.");
    const prepared = await prepareProjectExecution(
      options,
      project,
      manifest,
      state,
    );
    if (held !== undefined) {
      await held.release();
      held = undefined;
    }
    return await runLeasedSession(
      options,
      project,
      manifest,
      state,
      prepared.selected,
      prepared.command,
      prepared.args,
      prepared.env,
    );
  } finally {
    await held?.release();
  }
}

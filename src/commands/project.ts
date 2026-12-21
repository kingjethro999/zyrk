/** Project inspection and explicit execution dispatcher (SPEC 12.2, 18.3.1, D-1). */
import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import { findProjectBoundary } from "../config/paths.ts";
import { packageName } from "../install/lock.ts";
import {
  discoverWorkspaces,
  findWorkspaceRoot,
  planWorkspaceDependencies,
  selectWorkspaceImporters,
  workspaceScriptOrder,
} from "../install/workspaces.ts";
import { PROJECT_STATE_DIR } from "../project/projection.ts";
import { acquireLock } from "../util/locks.ts";
import { prepareProjectExecution, runLeasedSession } from "./project-exec.ts";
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

export async function runProjectCommand(
  options: ProjectCommandOptions,
): Promise<number> {
  const selectors: string[] = [];
  let recursive = false,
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
    } else if (arg === "--recursive" || arg === "-r") {
      recursive = true;
      consumed++;
    } else break;
  }
  if (consumed) {
    const root = await findWorkspaceRoot(options.cwd);
    if (!root || (recursive && selectors.length))
      throw fail(
        "ZYRK_USAGE",
        "Use exact --workspace selections or --recursive inside a workspace.",
      );
    const workspace = await discoverWorkspaces(root);
    let selected = recursive
      ? workspace.importers.filter((item) => item.id !== ".")
      : selectWorkspaceImporters(workspace, selectors);
    if (recursive) {
      const order = workspaceScriptOrder(planWorkspaceDependencies(workspace));
      selected = order.flatMap((id) =>
        selected.filter((item) => item.id === id),
      );
    }
    if (!selected.length)
      throw fail("ZYRK_USAGE", "No workspace importers were selected.");
    const control = await lstat(path.join(root, PROJECT_STATE_DIR)).catch(
      () => null,
    );
    if (!control?.isDirectory() || control.isSymbolicLink())
      throw fail(
        "ZYRK_STORE_CORRUPT",
        "Install the workspace before executing or inspecting its importers.",
      );
    const executingOuter =
      options.command === "run" || options.command === "exec";
    const outer = executingOuter
      ? undefined
      : await acquireLock(path.join(root, PROJECT_STATE_DIR, "project.lock"), {
          name: "workspace operation",
        });
    try {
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

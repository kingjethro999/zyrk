/** Project script authorization and lease-guarded child execution. */
import { constants } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { renderSessionEnd, renderSessionStart } from "../cli/terminal.ts";
import { resolveConfigFile, resolveStoreRoot } from "../config/paths.ts";
import { ZyrkError } from "../errors.ts";
import { validateScriptPolicy } from "../install/policy.ts";
import { openStoreDb } from "../store/db.ts";
import { Store } from "../store/layout.ts";
import { shellQuote } from "../util/common.ts";
import { randomId } from "../util/ids.ts";
import { acquireLock } from "../util/locks.ts";
import { currentProcessIdentity, superviseChild } from "../util/proc.ts";
import { CLI_VERSION } from "../version.ts";
import {
  fail,
  object,
  type Obj,
  type ProjectCommandOptions,
  type State,
} from "./project-inspect.ts";

export async function authorizeScript(
  env: NodeJS.ProcessEnv,
  selected: string,
): Promise<void> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(resolveConfigFile({ env }), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw fail(
      "ZYRK_POLICY_DENIED",
      "Cannot read user execution policy; project script execution is denied.",
    );
  }
  if (
    !object(raw) ||
    Object.keys(raw).some(
      (key) => key !== "scripts" && /script|policy|security/i.test(key),
    )
  )
    throw fail(
      "ZYRK_POLICY_DENIED",
      "Configured user script policy cannot be enforced by this runner; project script execution is denied.",
    );
  const policy = validateScriptPolicy(raw.scripts, (message) => {
    throw fail("ZYRK_POLICY_DENIED", message);
  });
  if (!policy) return;
  if (
    Array.isArray(policy.deny) &&
    policy.deny.some(
      (rule) =>
        rule === "*" || rule === selected || rule === `project:${selected}`,
    )
  )
    throw fail(
      "ZYRK_POLICY_DENIED",
      "The explicitly selected project script is denied by mandatory user policy.",
    );
}

export async function leasedChild(
  options: ProjectCommandOptions,
  state: State,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let store: Store;
  try {
    store = await Store.open({
      root: resolveStoreRoot({ env: options.env }).root,
    });
    store.requireInitialized();
  } catch {
    throw fail(
      "ZYRK_STORE_UNSAFE",
      "Cannot lease the installed graph in the selected user store.",
    );
  }
  const barrier = await acquireLock(
    path.join(store.paths.locksDir, "liveness.lock"),
    { name: "generation lease registration" },
  );
  let barrierHeld = true;
  let db: ReturnType<typeof openStoreDb> | undefined;
  const lease = "lease1_" + randomId("", 16);
  let registered = false;
  try {
    db = openStoreDb(store.paths.dbFile);
    const generation = db
      .prepare(
        "SELECT generation_id FROM generations WHERE generation_id = ? AND project_id = ? AND graph_digest = ? AND state = 'active'",
      )
      .get(state.generationId, state.projectId, state.graphDigest);
    if (!generation)
      throw fail(
        "ZYRK_STORE_CORRUPT",
        "Cannot lease the installed generation: its store registration is absent or inconsistent.",
      );
    const instances = db
      .prepare(
        "SELECT instance_id FROM generation_instances WHERE generation_id = ? ORDER BY instance_id",
      )
      .all(state.generationId)
      .map((row) => row.instance_id);
    const identity = currentProcessIdentity(),
      now = new Date().toISOString();
    db.prepare("INSERT INTO leases VALUES (?, ?, ?, ?, ?, 'active', ?, ?)").run(
      lease,
      identity.pid,
      identity.startId,
      hostname(),
      JSON.stringify({
        generationId: state.generationId,
        graphDigest: state.graphDigest,
        instances,
      }),
      now,
      now,
    );
    registered = true;
    await barrier.release();
    barrierHeld = false;
    try {
      return (
        await superviseChild(command, args, {
          cwd,
          env,
          stdout: options.stdout,
          stderr: options.stderr,
          onSpawn(pid, startId) {
            db!
              .prepare(
                "UPDATE leases SET holder_pid=?, holder_start_id=? WHERE lease_id=?",
              )
              .run(pid, startId, lease);
          },
        })
      ).exitCode;
    } catch (error) {
      throw new ZyrkError(
        "ZYRK_BUILD_FAILED",
        "Cannot launch the selected project command.",
        {
          cause: error,
          remedy:
            "Verify the project script or installed executable supports this OS and retry.",
        },
      );
    }
  } finally {
    try {
      if (registered)
        db!
          .prepare(
            "UPDATE leases SET state='released', heartbeat_at=? WHERE lease_id=?",
          )
          .run(new Date().toISOString(), lease);
    } finally {
      db?.close();
      if (barrierHeld) await barrier.release();
    }
  }
}

export async function prepareProjectExecution(
  options: ProjectCommandOptions,
  project: string,
  manifest: Obj,
  state: State,
): Promise<{
  selected: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}> {
  if (state.readiness !== "ready")
    throw fail(
      "ZYRK_SCRIPT_BLOCKED",
      "Cannot execute an intentionally unbuilt or unready dependency generation.",
    );
  let command: string, args: string[];
  const selected = options.args[0]!;
  if (options.command === "run") {
    await authorizeScript(options.env, selected);
    const scripts = manifest.scripts;
    if (
      !object(scripts) ||
      !Object.hasOwn(scripts, selected) ||
      typeof scripts[selected] !== "string"
    )
      throw fail("ZYRK_USAGE", "The selected project script is not declared.");
    const forwarded = options.args.slice(options.args[1] === "--" ? 2 : 1);
    command = "/bin/sh";
    args = [
      "-c",
      scripts[selected] +
        (forwarded.length ? " " + forwarded.map(shellQuote).join(" ") : ""),
    ];
  } else {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(selected))
      throw fail(
        "ZYRK_USAGE",
        "Select an installed executable by its local bin name.",
      );
    command = path.join(project, "node_modules/.bin", selected);
    try {
      await access(command, constants.X_OK);
      if (!(await lstat(await realpath(command))).isFile()) throw new Error();
    } catch {
      throw fail(
        "ZYRK_RESOLUTION_FAILED",
        "The selected executable is not installed locally; exec never fetches packages.",
      );
    }
    args = options.args.slice(options.args[1] === "--" ? 2 : 1);
  }
  const env = {
    ...options.env,
    PATH:
      path.join(project, "node_modules/.bin") +
      path.delimiter +
      (options.env.PATH ?? ""),
    INIT_CWD: options.initialCwd ?? options.cwd,
    npm_package_json: path.join(project, "package.json"),
    npm_execpath: path.resolve(import.meta.dirname, "../../bin/zyrk.js"),
    npm_config_user_agent: `zyrk/${CLI_VERSION} node/${process.version} ${process.platform} ${process.arch}`,
  };
  if (options.command === "run")
    Object.assign(env, {
      npm_lifecycle_event: selected,
      npm_lifecycle_script: (manifest.scripts as Obj)[selected],
    });
  return { selected, command, args, env };
}

export async function runLeasedSession(
  options: ProjectCommandOptions,
  project: string,
  manifest: Obj,
  state: State,
  selected: string,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const framed = options.stderr.isTTY === true && options.json !== true;
  const style = {
    isTTY: true,
    color: options.env.NO_COLOR === undefined && options.env.TERM !== "dumb",
  };
  const startedAt = Date.now();
  if (framed)
    options.stderr.write(
      renderSessionStart(
        {
          command: options.command === "run" ? "run" : "exec",
          name: selected,
          ...(options.command === "run"
            ? { script: String((manifest.scripts as Obj)[selected]) }
            : {}),
        },
        style,
      ),
    );
  const exitCode = await leasedChild(
    options,
    state,
    command,
    args,
    project,
    env,
  );
  if (framed)
    options.stderr.write(
      renderSessionEnd(
        { name: selected, exitCode, durationMs: Date.now() - startedAt },
        style,
      ),
    );
  return exitCode;
}

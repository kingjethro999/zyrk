/** Store and projects command dispatcher. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Store } from "../store/layout.ts";
import { acquireLock } from "../util/locks.ts";
import { collect, forgetProject, listProjects, pin } from "./store-gc.ts";
import { component, roots, status, usage, verify } from "./store-verify.ts";

/** All publication and root/lease mutation uses this same store barrier. */
export async function runStoreCommand(options: {
  command: "store" | "projects";
  args: readonly string[];
  store: Store;
  cwd: string;
  json?: boolean;
}): Promise<unknown> {
  const { store, args } = options;
  const [action, argument, extra] = args;
  if (options.command === "store" && action === "path" && args.length === 1)
    return { path: store.root };
  if (!store.initialized) {
    if (action === "status" && args.length === 1) return { initialized: false };
    if (
      options.command === "projects" &&
      action === "list" &&
      args.length === 1
    )
      return { projects: [] };
    store.requireInitialized();
  }
  const barrier = await acquireLock(
    path.join(store.paths.locksDir, "liveness.lock"),
    { name: "store liveness", timeoutMs: 30_000 },
  );
  try {
    if (options.command === "projects") {
      if (action === "list" && args.length === 1)
        return await listProjects(store);
      if (action === "forget" && argument && !extra)
        return await forgetProject(store, argument);
      usage();
    }
    if (action === "status" && args.length === 1) return await status(store);
    if (action === "verify" && argument === "--full" && !extra)
      return await verify(store);
    if (action === "gc" && (!argument || argument === "--dry-run") && !extra)
      return await collect(store, argument === "--dry-run");
    if (action === "pin" && argument && !extra)
      return await pin(store, path.resolve(options.cwd, argument));
    if (action === "unpin" && argument && !extra) {
      component(argument);
      const found = (await roots(store)).find(
        (r) => r.id === `${argument}.json` && r.root.kind === "pin",
      );
      if (!found) usage();
      await fs.unlink(path.join(store.paths.pinsDir, found.id));
      return {
        unpinned: argument,
        impact:
          "The closure can become eligible for collection after its unreferenced grace period; installed project roots remain protected.",
      };
    }
    usage();
  } finally {
    await barrier.release();
  }
}

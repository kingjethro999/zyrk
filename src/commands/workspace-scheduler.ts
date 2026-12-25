/** Topological parallel workspace task scheduler (pnpm/Yarn-style DAG runner). */
import { availableParallelism } from "node:os";
import {
  createPalette,
  prettyMs,
  sanitizeScriptLine,
  type TerminalStyle,
} from "../cli/terminal.ts";
import type {
  WorkspaceImporter,
  WorkspaceImporterPlan,
} from "../install/workspaces.ts";

export type WritableStreamLike = {
  write(chunk: string): unknown;
};

export type WorkspaceTaskOutcome = {
  exitCode: number;
  skipped?: boolean;
};

export type WorkspaceScheduleOptions = {
  selected: readonly WorkspaceImporter[];
  plan: readonly WorkspaceImporterPlan[];
  concurrency?: number;
  topological?: boolean;
  bail?: boolean;
  aggregateOutput?: boolean;
  dryRun?: boolean;
  style?: TerminalStyle;
  stdout: WritableStreamLike;
  stderr: WritableStreamLike;
  runMember: (
    member: WorkspaceImporter,
    streams: { stdout: WritableStreamLike; stderr: WritableStreamLike },
  ) => Promise<WorkspaceTaskOutcome>;
};

const PREFIX_COLORS = ["cyan", "magenta", "green", "yellow", "blue"] as const;

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type PrefixedStream = WritableStreamLike & { flush(): void };

function createLinePrefixStream(
  target: WritableStreamLike,
  prefix: string,
  buffer: string[] | undefined,
): PrefixedStream {
  let remainder = "";
  const emitLine = (line: string) => {
    const formatted = `${prefix}${sanitizeScriptLine(line)}\n`;
    if (buffer !== undefined) buffer.push(formatted);
    else target.write(formatted);
  };
  return {
    write(chunk: string): void {
      const combined = remainder + chunk;
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) emitLine(line);
    },
    flush(): void {
      if (remainder.length > 0) {
        emitLine(remainder);
        remainder = "";
      }
    },
  };
}

/**
 * Compute topological dependency waves over the selected workspace importers.
 * When `topological` is false, all selected importers run in a single wave.
 * Cycles are broken deterministically in lexical order so scheduling never deadlocks.
 */
export function computeExecutionWaves(
  selected: readonly WorkspaceImporter[],
  plan: readonly WorkspaceImporterPlan[],
  topological: boolean,
): WorkspaceImporter[][] {
  const byId = new Map(selected.map((m) => [m.id, m]));
  const ids = [...byId.keys()].sort(compareIds);
  if (!topological || ids.length <= 1) {
    return ids.length ? [ids.map((id) => byId.get(id)!)] : [];
  }
  const depsById = new Map<string, Set<string>>();
  for (const id of ids) depsById.set(id, new Set());
  for (const entry of plan) {
    if (!byId.has(entry.importer.id)) continue;
    const set = depsById.get(entry.importer.id)!;
    for (const dep of entry.dependencies) {
      if (
        dep.selection.kind === "local" &&
        dep.selection.importer !== entry.importer.id &&
        byId.has(dep.selection.importer)
      ) {
        set.add(dep.selection.importer);
      }
    }
  }
  const remaining = new Set(ids);
  const waves: WorkspaceImporter[][] = [];
  while (remaining.size > 0) {
    let ready = [...remaining]
      .filter((id) => {
        for (const dep of depsById.get(id)!) {
          if (remaining.has(dep)) return false;
        }
        return true;
      })
      .sort(compareIds);
    if (ready.length === 0) {
      // Break a cycle deterministically on the lexically smallest importer.
      ready = [[...remaining].sort(compareIds)[0]!];
    }
    waves.push(ready.map((id) => byId.get(id)!));
    for (const id of ready) remaining.delete(id);
  }
  return waves;
}

/**
 * Schedule and execute workspace members respecting local dependency order,
 * concurrency cap, bail policy, output aggregation, and dry-run previews.
 */
export async function runWorkspaceSchedule(
  options: WorkspaceScheduleOptions,
): Promise<number> {
  const selected = options.selected;
  if (selected.length === 0) return 0;
  const topological = options.topological !== false;
  const bail = options.bail !== false;
  const aggregateOutput = options.aggregateOutput === true;
  const style = options.style ?? {};
  const palette = createPalette(style);
  const concurrency = Math.max(
    1,
    Math.min(
      selected.length,
      options.concurrency ?? Math.min(8, Math.max(2, availableParallelism())),
    ),
  );

  if (options.dryRun) {
    const waves = computeExecutionWaves(selected, options.plan, topological);
    const lines: string[] = [];
    for (let i = 0; i < waves.length; i += 1) {
      const wave = waves[i]!;
      const names = wave.map((m) => m.manifest.name ?? m.id).join(", ");
      lines.push(
        `Wave ${i + 1} (${wave.length} ${wave.length === 1 ? "package" : "packages"}): ${names}`,
      );
    }
    options.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  const byId = new Map(selected.map((m) => [m.id, m]));
  const ids = [...byId.keys()].sort(compareIds);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const depsOf = new Map<string, Set<string>>();
  for (const id of ids) {
    inDegree.set(id, 0);
    dependents.set(id, []);
    depsOf.set(id, new Set());
  }
  if (topological) {
    for (const entry of options.plan) {
      const id = entry.importer.id;
      if (!byId.has(id)) continue;
      for (const dep of entry.dependencies) {
        if (dep.selection.kind !== "local") continue;
        const depId = dep.selection.importer;
        if (depId === id || !byId.has(depId)) continue;
        if (depsOf.get(id)!.has(depId)) continue;
        depsOf.get(id)!.add(depId);
        inDegree.set(id, inDegree.get(id)! + 1);
        dependents.get(depId)!.push(id);
      }
    }
  }
  for (const list of dependents.values()) list.sort(compareIds);

  const prefixById = new Map<string, string>();
  ids.forEach((id, index) => {
    const member = byId.get(id)!;
    const rawLabel = `[${member.manifest.name ?? member.id}]`;
    const colorName = PREFIX_COLORS[index % PREFIX_COLORS.length]!;
    const colored =
      style.isTTY && style.color !== false
        ? palette[colorName](rawLabel)
        : rawLabel;
    prefixById.set(id, `${colored} `);
  });

  const startedAt = Date.now();
  const ready: string[] = ids
    .filter((id) => inDegree.get(id) === 0)
    .sort(compareIds);
  const scheduled = new Set<string>(ready);
  const completed = new Set<string>();
  let running = 0;
  let stopped = false;
  let firstNonZero = 0;
  let firstError: unknown;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;

  await new Promise<void>((resolve) => {
    const maybeBreakCycle = () => {
      if (ready.length > 0 || running > 0 || stopped) return;
      const pending = ids.filter(
        (id) => !completed.has(id) && !scheduled.has(id),
      );
      if (pending.length === 0) return;
      const chosen = pending[0]!;
      scheduled.add(chosen);
      ready.push(chosen);
    };

    const pump = () => {
      if (!stopped) maybeBreakCycle();
      while (!stopped && running < concurrency && ready.length > 0) {
        const id = ready.shift()!;
        const member = byId.get(id)!;
        const prefix = prefixById.get(id)!;
        const outBuf: string[] | undefined = aggregateOutput ? [] : undefined;
        const errBuf: string[] | undefined = aggregateOutput ? [] : undefined;
        const outStream = createLinePrefixStream(
          options.stdout,
          prefix,
          outBuf,
        );
        const errStream = createLinePrefixStream(
          options.stderr,
          prefix,
          errBuf,
        );
        running += 1;
        void (async () => {
          let outcome: WorkspaceTaskOutcome = { exitCode: 1 };
          let caught: unknown;
          try {
            outcome = await options.runMember(member, {
              stdout: outStream,
              stderr: errStream,
            });
          } catch (error) {
            caught = error;
          } finally {
            outStream.flush();
            errStream.flush();
            if (outBuf && outBuf.length > 0)
              options.stdout.write(outBuf.join(""));
            if (errBuf && errBuf.length > 0)
              options.stderr.write(errBuf.join(""));
          }
          running -= 1;
          completed.add(id);
          if (caught !== undefined) {
            failed += 1;
            if (firstError === undefined) firstError = caught;
            if (bail) stopped = true;
          } else if (outcome.skipped) {
            skipped += 1;
          } else if (outcome.exitCode !== 0) {
            failed += 1;
            if (firstNonZero === 0) firstNonZero = outcome.exitCode;
            if (bail) stopped = true;
          } else {
            succeeded += 1;
          }
          if (
            !stopped &&
            caught === undefined &&
            (outcome.exitCode === 0 || outcome.skipped || !bail)
          ) {
            for (const depId of dependents.get(id)!) {
              if (scheduled.has(depId) || completed.has(depId)) continue;
              const nextDeg = inDegree.get(depId)! - 1;
              inDegree.set(depId, nextDeg);
              if (nextDeg <= 0) {
                scheduled.add(depId);
                ready.push(depId);
              }
            }
            ready.sort(compareIds);
          } else if (!bail) {
            for (const depId of dependents.get(id)!) {
              if (scheduled.has(depId) || completed.has(depId)) continue;
              const nextDeg = inDegree.get(depId)! - 1;
              inDegree.set(depId, nextDeg);
              if (nextDeg <= 0) {
                scheduled.add(depId);
                ready.push(depId);
              }
            }
            ready.sort(compareIds);
          }
          if (stopped && running === 0) {
            resolve();
            return;
          }
          pump();
          if (running === 0 && (ready.length === 0 || stopped)) {
            resolve();
          }
        })();
      }
      if (running === 0 && (ready.length === 0 || stopped)) {
        resolve();
      }
    };
    pump();
  });

  if (style.isTTY && selected.length > 1) {
    const parts = [
      succeeded > 0 ? palette.green(`✓ ${succeeded} succeeded`) : "",
      failed > 0 ? palette.red(`✖ ${failed} failed`) : "",
      skipped > 0 ? palette.dim(`· ${skipped} skipped`) : "",
    ].filter(Boolean);
    options.stderr.write(
      `${parts.join("  ")}  ${palette.dim(`in ${prettyMs(Date.now() - startedAt)}`)}\n`,
    );
  }

  if (firstError !== undefined) throw firstError;
  return firstNonZero;
}

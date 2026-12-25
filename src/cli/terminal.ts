import { renderPeerIssues } from "../install/peer-rules.ts";
import type { UnmetPeer } from "../resolve/resolver.ts";

export type TerminalStyle = { isTTY?: boolean; color?: boolean };

export type Palette = {
  bold: (value: string) => string;
  dim: (value: string) => string;
  red: (value: string) => string;
  green: (value: string) => string;
  yellow: (value: string) => string;
  blue: (value: string) => string;
  magenta: (value: string) => string;
  cyan: (value: string) => string;
  gray: (value: string) => string;
};

/** Create ANSI SGR stylers that degrade to identity when non-TTY or NO_COLOR. */
export function createPalette(style: TerminalStyle = {}): Palette {
  const wrap = (code: number) => (value: string) =>
    style.isTTY && style.color !== false
      ? `\u001b[${code}m${value}\u001b[0m`
      : value;
  return {
    bold: wrap(1),
    dim: wrap(2),
    red: wrap(31),
    green: wrap(32),
    yellow: wrap(33),
    blue: wrap(34),
    magenta: wrap(35),
    cyan: wrap(36),
    gray: wrap(90),
  };
}

/** Human-friendly elapsed duration matching pnpm/Bun style. */
export function prettyMs(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Human-friendly binary byte count. */
export function prettyBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KiB`;
  if (safe < 1024 * 1024 * 1024)
    return `${(safe / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;

/** Visible column count ignoring ANSI SGR color sequences. */
export function visibleWidth(text: string): number {
  return text.replace(ANSI_SGR_RE, "").length;
}

/**
 * Sanitize one line from a child script so it can preserve safe SGR colors
 * while blocking OSC title spoofing, cursor movement, clear-screen CSI, and
 * raw C0/C1 control characters.
 */
export function sanitizeScriptLine(line: string): string {
  return (
    line
      // Drop OSC sequences (BEL or ST terminated).
      .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, "")
      // Drop non-SGR CSI sequences (keep SGR ending in `m`).
      .replace(/\u001b\[[0-?]*[ -/]*[@-ln-~]/g, "")
      // Drop remaining two-char ESC sequences not starting SGR `[`.
      .replace(/\u001b(?!\[[0-9;]*m)[@-Z\\-_]/g, "")
      // Drop remaining C0/C1 controls except TAB (0x09) and ESC (0x1b, kept for SGR).
      .replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]/g, "")
      // Strip any stray lone ESC not followed by `[<digits/semicolons>m`.
      .replace(/\u001b(?!\[[0-9;]*m)/g, "")
  );
}

/** Render an aligned table using ANSI-aware column widths. */
export function renderTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  style: TerminalStyle = {},
): string {
  if (headers.length === 0) return "";
  const widths = headers.map((header, idx) =>
    Math.max(
      visibleWidth(header),
      ...rows.map((row) => visibleWidth(row[idx] ?? "")),
    ),
  );
  const padCell = (cell: string, width: number, isLast: boolean) => {
    if (isLast) return cell;
    const gap = Math.max(0, width - visibleWidth(cell));
    return `${cell}${" ".repeat(gap)}`;
  };
  const palette = createPalette(style);
  const headerLine = headers
    .map((header, idx) =>
      padCell(
        style.isTTY ? palette.bold(header) : header,
        widths[idx]!,
        idx === headers.length - 1,
      ),
    )
    .join("  ");
  const lines: string[] = [headerLine];
  if (style.isTTY) {
    lines.push(palette.dim(widths.map((w) => "─".repeat(w)).join("  ")));
  }
  for (const row of rows) {
    lines.push(
      headers
        .map((_h, idx) =>
          padCell(row[idx] ?? "", widths[idx]!, idx === headers.length - 1),
        )
        .join("  "),
    );
  }
  return `${lines.join("\n")}\n`;
}

const RAW_PEER_SUMMARY_RE =
  /^\d+ unmet peer dependenc(?:y|ies), installed as npm would:/;
const PLATFORM_SKIP_INFO_RE =
  /^Skipped \d+ platform-specific optional dependencies/;

/**
 * Render install/dependency warnings for stderr. Plain redirected output stays
 * byte-for-byte compatible (`zyrk: <warning>`), while interactive TTY output
 * upgrades warnings to `! WARN` badges, dims expected platform skips, and
 * replaces the wrapped peer line with the grouped pnpm-style peer tree.
 */
export function renderInstallWarnings(
  warnings: readonly string[],
  unmetPeers: readonly UnmetPeer[] | undefined,
  style: TerminalStyle = {},
): string {
  if (!style.isTTY) return warnings.map((w) => `zyrk: ${w}\n`).join("");
  const palette = createPalette(style);
  const hasStructuredPeers = unmetPeers !== undefined && unmetPeers.length > 0;
  const lines: string[] = [];
  for (const warning of warnings) {
    if (hasStructuredPeers && RAW_PEER_SUMMARY_RE.test(warning)) continue;
    const text = clean(warning);
    if (PLATFORM_SKIP_INFO_RE.test(text)) {
      lines.push(palette.dim(`· ${text}`));
    } else {
      lines.push(`${palette.yellow("! WARN")}  ${text}`);
    }
  }
  let output = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  if (hasStructuredPeers) {
    output += renderPeerIssues(unmetPeers, style);
  }
  return output;
}

export type HumanSummary = {
  tone: "success" | "attention" | "failure" | "status";
  heading: string;
  facts: string[];
  next?: string;
};

export function renderSummary(
  summary: HumanSummary,
  style: TerminalStyle,
): string {
  const marker = { success: "✓", attention: "!", failure: "✖", status: "›" }[
    summary.tone
  ];
  const color = { success: 32, attention: 33, failure: 31, status: 2 }[
    summary.tone
  ];
  return `${paint(marker, color, style)} ${summary.heading}\n${summary.facts.map((fact) => `  ${fact}\n`).join("")}${summary.next ? `  Next: ${summary.next}\n` : ""}`;
}

/** Command facts stay separate from their terminal presentation and JSON data. */
export function commandSummary(
  command: string,
  value: Record<string, unknown>,
): HumanSummary | undefined {
  if (
    command === "doctor" &&
    typeof value.ok === "boolean" &&
    Array.isArray(value.diagnostics)
  ) {
    const diagnostics = value.diagnostics as Array<{
      severity: string;
      code: string;
      message: string;
    }>;
    return {
      tone: !value.ok
        ? "failure"
        : diagnostics.length
          ? "attention"
          : "success",
      heading: !value.ok
        ? "Project needs attention"
        : diagnostics.length
          ? "Project checks passed with warnings"
          : "Project checks passed",
      facts: diagnostics.length
        ? diagnostics.map((d) => `${d.severity}: ${d.code}: ${d.message}`)
        : ["Lock, links, build readiness, and store safety checked."],
      ...(!value.ok
        ? {
            next: "Review these diagnostics before choosing install or repair.",
          }
        : {}),
    };
  }
  if (command.startsWith("store") && typeof value.initialized === "boolean") {
    return {
      tone: "status",
      heading: value.initialized
        ? "Shared store status"
        : "Shared store is not initialized",
      facts: value.initialized
        ? [
            `Retention roots: ${value.retentionRoots ?? "unavailable"}`,
            `Logical bytes: ${value.logicalBytes ?? "unavailable"}`,
            `Allocated bytes estimate: ${value.allocatedBytesEstimate ?? "unavailable"}`,
            String(
              value.allocationMethod ??
                "Physical allocation measurement unavailable.",
            ),
            "Private builds, fetch caches, and exclusive reclaimable bytes are not measured here.",
          ]
        : ["No store content has been inspected."],
    };
  }
  if (command.startsWith("store") && value.verified === true)
    return {
      tone: "success",
      heading: "Shared store verification passed",
      facts: [
        `Sources: ${value.sources}; objects: ${value.objects}; realizations: ${value.realizations}`,
      ],
    };
  if (
    command.startsWith("store") &&
    typeof value.dryRun === "boolean" &&
    Array.isArray(value.candidates)
  )
    return {
      tone: "status",
      heading: value.dryRun
        ? "Store collection preview"
        : "Store collection complete",
      facts: [
        `Eligible entries: ${value.candidates.length}; removed: ${value.removed}; retained: ${value.retained}`,
        `Within grace period: ${value.graceRetained}`,
        `Selected logical bytes: ${value.logicalBytesSelected}; physical bytes reclaimed: ${value.physicalBytesReclaimed}`,
        ...(Array.isArray(value.retentionReasons)
          ? value.retentionReasons.map(String)
          : []),
      ],
      ...(value.dryRun
        ? { next: "Review eligibility; run zyrk store gc to apply collection." }
        : {}),
    };
  if (value.status === "unavailable")
    return {
      tone: "attention",
      heading: `${command} is unavailable`,
      facts: [
        "No clean result can be established.",
        ...Object.entries(value)
          .filter(
            ([key]) => !["schemaVersion", "status", "command"].includes(key),
          )
          .map(([key, item]) => `${key}: ${JSON.stringify(item)}`),
      ],
    };
  return undefined;
}

function paint(value: string, code: number, style: TerminalStyle): string {
  return style.isTTY && style.color !== false
    ? `\u001b[${code}m${value}\u001b[0m`
    : value;
}

/** Render command summaries for people while preserving redirected output. */
export function renderCommandOutput(
  command: string,
  output: string,
  style: TerminalStyle = {},
): string {
  if (!style.isTTY || output === "") return output;
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    value = undefined;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const semantic = commandSummary(command, value as Record<string, unknown>);
    if (semantic) return renderSummary(semantic, style);
    const summary = { ...(value as Record<string, unknown>) };
    delete summary.schemaVersion;
    delete summary.status;
    delete summary.command;
    const body = JSON.stringify(summary, null, 2).replace(
      /^(\s*)"([^\"]+)":/gm,
      (_match, indent: string, key: string) =>
        `${indent}${paint(`${key}:`, 2, style)}`,
    );
    return `${paint("✓", 32, style)} zyrk ${command}\n${body}\n`;
  }
  const lines = output.trimEnd().split("\n");
  const first = lines.shift() ?? "";
  const heading = first.startsWith("✓")
    ? `${paint("✓", 32, style)}${first.slice(1)}`
    : `${paint("✓", 32, style)} ${first}`;
  return `${heading}${lines.length ? `\n${lines.join("\n")}` : ""}\n`;
}

/** Make stable CLI diagnostics easier to scan without changing their content. */
export function renderCommandError(
  error: string,
  style: TerminalStyle = {},
): string {
  if (!style.isTTY) return error;
  const match = /^zyrk: error ([A-Z0-9_]+): ([^\n]+)(?:\n([\s\S]*?))?\n?$/.exec(
    error,
  );
  if (!match) return error;
  const [, code, message, remedy] = match;
  return `${paint("✖", 31, style)} zyrk ${code}\n  ${message}${
    remedy ? `\n  ${paint("↳", 33, style)} ${remedy}` : ""
  }\n`;
}

const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

/** Announce a supervised project session; shown only on an interactive stderr. */
export function renderSessionStart(
  session: { command: "run" | "exec"; name: string; script?: string },
  style: TerminalStyle = {},
): string {
  const script = session.script === undefined ? "" : clean(session.script);
  const shown = script.length > 96 ? `${script.slice(0, 95)}…` : script;
  return `${paint("›", 36, style)} ${paint(`zyrk ${session.command}`, 2, style)} ${paint(clean(session.name), 1, style)}${shown ? paint(`  ${shown}`, 2, style) : ""}\n`;
}

/** Report how a supervised project session ended, with its wall time. */
export function renderSessionEnd(
  session: { name: string; exitCode: number; durationMs: number },
  style: TerminalStyle = {},
): string {
  const seconds = session.durationMs / 1000;
  const took =
    seconds < 60
      ? `${seconds.toFixed(1)}s`
      : `${Math.floor(seconds / 60)}m ${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
  const name = clean(session.name);
  // 130 and 143 are the shell's codes for SIGINT and SIGTERM: a stop the
  // person asked for, not a failure of the script.
  const [marker, code, text] =
    session.exitCode === 0
      ? ["✓", 32, `${name} finished`]
      : session.exitCode === 130 || session.exitCode === 143
        ? ["!", 33, `${name} stopped`]
        : ["✖", 31, `${name} exited with code ${session.exitCode}`];
  return `${paint(marker, code, style)} ${text} ${paint(`in ${took}`, 2, style)}\n`;
}

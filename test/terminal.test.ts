import { expect, it } from "vitest";
import {
  createPalette,
  prettyBytes,
  prettyMs,
  renderCommandError,
  renderCommandOutput,
  renderInstallWarnings,
  renderSessionEnd,
  renderSessionStart,
  renderTable,
  sanitizeScriptLine,
  visibleWidth,
} from "../src/cli/terminal.ts";

it("turns structured command results into a readable TTY summary", () => {
  const output = renderCommandOutput(
    "store status",
    '{"schemaVersion":1,"status":"ok","initialized":true,"objects":4}\n',
    { isTTY: true, color: false },
  );
  expect(output).toBe(
    "› Shared store status\n  Retention roots: unavailable\n  Logical bytes: unavailable\n  Allocated bytes estimate: unavailable\n  Physical allocation measurement unavailable.\n  Private builds, fetch caches, and exclusive reclaimable bytes are not measured here.\n",
  );
});

it("never paints failing doctor or unavailable audit results as success", () => {
  const doctor = renderCommandOutput(
    "doctor",
    JSON.stringify({
      ok: false,
      diagnostics: [
        {
          severity: "error",
          code: "ZYRK_LOCK_MISMATCH",
          message: "Lock differs.",
        },
      ],
    }),
    { isTTY: true, color: false },
  );
  expect(doctor).toContain("✖ Project needs attention");
  expect(doctor).not.toContain("✓");
  const audit = renderCommandOutput("audit", '{"status":"unavailable"}', {
    isTTY: true,
    color: false,
  });
  expect(audit).toContain("! audit is unavailable");
  expect(audit).not.toContain("✓");
  expect(audit).not.toContain("\u001b");
});

it("keeps redirected command output byte-for-byte unchanged", () => {
  const output = '{"schemaVersion":1,"status":"ok"}\n';
  expect(renderCommandOutput("store status", output)).toBe(output);
});

it("formats actionable errors for a TTY and preserves plain diagnostics", () => {
  const error =
    "zyrk: error ZYRK_LOCK_MISMATCH: The installed graph disagrees.\nRun zyrk install and retry.\n";
  expect(renderCommandError(error, { isTTY: true, color: false })).toBe(
    "✖ zyrk ZYRK_LOCK_MISMATCH\n  The installed graph disagrees.\n  ↳ Run zyrk install and retry.\n",
  );
  expect(renderCommandError(error)).toBe(error);
});

it("frames project sessions with their script, outcome, and wall time", () => {
  const plain = { isTTY: true, color: false };
  expect(
    renderSessionStart(
      { command: "run", name: "dev", script: "next dev\u001b[2J --port 5199" },
      plain,
    ),
  ).toBe("› zyrk run dev  next dev [2J --port 5199\n");
  expect(renderSessionStart({ command: "exec", name: "tsc" }, plain)).toBe(
    "› zyrk exec tsc\n",
  );
  expect(
    renderSessionEnd({ name: "build", exitCode: 0, durationMs: 1234 }, plain),
  ).toBe("✓ build finished in 1.2s\n");
  expect(
    renderSessionEnd({ name: "build", exitCode: 2, durationMs: 61_000 }, plain),
  ).toBe("✖ build exited with code 2 in 1m 01s\n");
  // Ctrl-C on a dev server is a requested stop, never painted as a failure.
  expect(
    renderSessionEnd({ name: "dev", exitCode: 130, durationMs: 500 }, plain),
  ).toBe("! dev stopped in 0.5s\n");
  expect(
    renderSessionEnd(
      { name: "dev", exitCode: 0, durationMs: 500 },
      {
        isTTY: true,
      },
    ),
  ).toContain("\u001b[32m✓\u001b[0m");
});

it("provides ANSI-aware palette, duration, byte, width, and script sanitization helpers", () => {
  const plain = createPalette({ isTTY: false });
  expect(plain.green("ok")).toBe("ok");
  const color = createPalette({ isTTY: true, color: true });
  expect(color.cyan("ws")).toBe("\u001b[36mws\u001b[0m");

  expect(prettyMs(42)).toBe("42ms");
  expect(prettyMs(1250)).toBe("1.3s");
  expect(prettyMs(65_000)).toBe("1m 05s");

  expect(prettyBytes(512)).toBe("512 B");
  expect(prettyBytes(2048)).toBe("2.0 KiB");
  expect(prettyBytes(2 * 1024 * 1024)).toBe("2.00 MiB");

  expect(visibleWidth("\u001b[35m\u001b[1m@ws/app\u001b[0m\u001b[0m")).toBe(7);

  // Keeps safe SGR color sequences while stripping OSC title spoof, cursor CSI, and raw controls.
  expect(
    sanitizeScriptLine(
      "\u001b]0;pwned\u0007\u001b[2J\u001b[32mPASS\u001b[0m\x07 ok\u001b[10A",
    ),
  ).toBe("\u001b[32mPASS\u001b[0m ok");
});

it("renders aligned ANSI-aware tables with plain fallback", () => {
  const plainTable = renderTable(
    ["Name", "Status"],
    [
      ["alpha", "ok"],
      ["b", "done"],
    ],
    { isTTY: false },
  );
  expect(plainTable).toBe("Name   Status\nalpha  ok\nb      done\n");

  const ttyTable = renderTable(
    ["Name", "Status"],
    [["\u001b[35malpha\u001b[0m", "ok"]],
    { isTTY: true, color: true },
  );
  expect(ttyTable).toContain("\u001b[1mName\u001b[0m");
  expect(ttyTable).toContain("─────  ──────");
  expect(ttyTable).toContain("\u001b[35malpha\u001b[0m  ok");
});

it("formats install warnings cleanly on TTY while preserving plain redirected output", () => {
  const warnings = [
    "Skipped 81 platform-specific optional dependencies across 81 package variants; this is expected when selecting dependencies for the current platform.",
    "1 unmet peer dependency, installed as npm would: eslint-plugin-react@7.37.5 wants eslint@^9 (found 10.17.0). Review it if the affected tools misbehave.",
    "Root postinstall hook was not run; invoke it explicitly after installation.",
  ];
  const unmet = [
    {
      peer: "eslint",
      range: "^9",
      found: "10.17.0",
      requiredBy: "eslint-plugin-react@7.37.5",
    },
  ];
  expect(renderInstallWarnings(warnings, unmet, { isTTY: false })).toBe(
    warnings.map((w) => `zyrk: ${w}\n`).join(""),
  );

  const tty = renderInstallWarnings(warnings, unmet, {
    isTTY: true,
    color: false,
  });
  expect(tty).not.toContain("\u001b");
  expect(tty).toContain("· Skipped 81 platform-specific optional dependencies");
  expect(tty).toContain("! WARN  Root postinstall hook was not run");
  expect(tty).not.toContain("installed as npm would:");
  expect(tty).toContain("! Issues with peer dependencies found");
  expect(tty).toContain("✕ unmet peer eslint (found 10.17.0)");
});

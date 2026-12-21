import { describe, expect, it } from "vitest";
import {
  bootstrapCommand,
  legacyNpmCommand,
  platformGuidance,
  windowsBootstrapCommand,
} from "../web/lib/platform-guidance.ts";

describe("website platform guidance", () => {
  it("exposes per-platform bootstrap commands without mixing shells", () => {
    expect(bootstrapCommand).toBe(
      "curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh",
    );
    expect(windowsBootstrapCommand).toBe(
      "irm https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.ps1 | iex",
    );
    expect(legacyNpmCommand).toBe("npm install --global zyrk@0.8.9");
    expect(platformGuidance).toHaveLength(3);
    expect(platformGuidance.every((item) => item.summary.length > 20)).toBe(
      true,
    );
    expect(
      platformGuidance.find((item) => item.id === "linux")?.bootstrapCommand,
    ).toBe(bootstrapCommand);
    expect(
      platformGuidance.find((item) => item.id === "macos")?.bootstrapCommand,
    ).toBe(bootstrapCommand);
    expect(
      platformGuidance.find((item) => item.id === "windows")?.bootstrapCommand,
    ).toBe(windowsBootstrapCommand);
  });

  it("reflects accurate Node.js project install availability across platforms", () => {
    expect(
      platformGuidance
        .filter((item) => item.projectCommand !== null)
        .map((item) => item.id),
    ).toEqual(["linux", "macos"]);
    expect(platformGuidance.find((item) => item.id === "linux")).toMatchObject({
      status: "initial-target",
      projectCommand: "zyrk install",
    });
    expect(platformGuidance.find((item) => item.id === "macos")).toMatchObject({
      status: "evidence-gated",
      projectCommand: "zyrk install",
    });
  });

  it("makes the Windows ACL gate explicit and supplies no install command", () => {
    const windows = platformGuidance.find((item) => item.id === "windows");
    expect(windows).toMatchObject({
      status: "unavailable",
      projectCommand: null,
    });
    expect(windows?.evidence).toContain("account-isolating ACL");
  });
});

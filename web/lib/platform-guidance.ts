export const bootstrapCommand =
  "curl -fsSL https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.sh | sh";

export const windowsBootstrapCommand =
  "irm https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.ps1 | iex";

export const legacyNpmCommand = "npm install --global zyrk@0.8.9";

export type PlatformGuidance = {
  id: "linux" | "macos" | "windows";
  name: string;
  status: "initial-target" | "evidence-gated" | "unavailable";
  summary: string;
  bootstrapCommand: string;
  projectCommand: string | null;
  evidence: string;
};

export const platformGuidance: readonly PlatformGuidance[] = [
  {
    id: "linux",
    name: "Linux",
    status: "initial-target",
    summary:
      "The initial native shared-store target. Bootstrap from GitHub releases, then install project dependencies with Zyrk.",
    bootstrapCommand,
    projectCommand: "zyrk install",
    evidence:
      "Ubuntu runs the repository check gate and framework fixtures; support remains pre-release.",
  },
  {
    id: "macos",
    name: "macOS",
    status: "evidence-gated",
    summary:
      "Runs on Node.js 24+ and passes the full CI check gate. Native shared-store release evidence is still being completed.",
    bootstrapCommand,
    projectCommand: "zyrk install",
    evidence:
      "CI checks pass on macOS; the native filesystem and framework release checklist remains in progress.",
  },
  {
    id: "windows",
    name: "Windows",
    status: "unavailable",
    summary:
      "The CLI runs on Node.js 24+ and can be bootstrapped with PowerShell for inspection. Native shared-store project installation is currently blocked.",
    bootstrapCommand: windowsBootstrapCommand,
    projectCommand: null,
    evidence:
      "Windows native store installs remain blocked until an account-isolating ACL implementation passes real NTFS filesystem tests.",
  },
];

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Packument } from "../src/fetch/registry.ts";
import {
  filterUnmetPeers,
  isPeerAllowedByRules,
  matchesPeerPattern,
  parsePeerDependencyRules,
  renderPeerIssues,
} from "../src/install/peer-rules.ts";
import { resolveWorkspaceGraph } from "../src/install/workspace-graph.ts";
import type { WorkspaceProject } from "../src/install/workspaces.ts";
import {
  resolveRequirements,
  type MetadataProvider,
} from "../src/resolve/resolver.ts";

const origin = "https://registry.example.com/";

function provider(
  versions: Record<
    string,
    { deps?: Record<string, string>; peers?: Record<string, string> }
  >,
): MetadataProvider {
  return {
    origin,
    async packument(name: string): Promise<Packument> {
      const entries = Object.entries(versions).filter(([k]) =>
        k.startsWith(`${name}@`),
      );
      if (entries.length === 0) {
        throw new Error(`Missing packument for ${name}`);
      }
      const distVersions: Packument["versions"] = {};
      let latest = "";
      for (const [key, fake] of entries) {
        const version = key.slice(name.length + 1);
        latest = version;
        distVersions[version] = {
          name,
          version,
          dist: {
            tarball: `${origin}${name}-${version}.tgz`,
            integrity: `sha512-${createHash("sha512").update(key).digest("base64")}`,
          },
          ...(fake.deps ? { dependencies: fake.deps } : {}),
          ...(fake.peers ? { peerDependencies: fake.peers } : {}),
        };
      }
      return {
        name,
        distTags: { latest },
        versions: distVersions,
      };
    },
  };
}

describe("parsePeerDependencyRules", () => {
  it("returns undefined for absent config and validates well-formed rules", () => {
    expect(parsePeerDependencyRules(undefined)).toBeUndefined();
    const rules = parsePeerDependencyRules({
      allowAny: ["@babel/*", "eslint"],
      ignoreMissing: ["typescript"],
      allowedVersions: {
        eslint: "10",
        "eslint-plugin-react@7>eslint": "10",
        "@scope/plugin>react": "18 || 19",
      },
    });
    expect(rules).toEqual({
      allowAny: ["@babel/*", "eslint"],
      ignoreMissing: ["typescript"],
      allowedVersions: {
        eslint: "10",
        "eslint-plugin-react@7>eslint": "10",
        "@scope/plugin>react": "18 || 19",
      },
    });
  });

  it("rejects malformed shapes with ZYRK_POLICY_DENIED", () => {
    const invalid = [
      null,
      [],
      "eslint",
      { unknownKey: true },
      { allowAny: "eslint" },
      { allowAny: [""] },
      { allowAny: ["bad\x1bname"] },
      { ignoreMissing: [123] },
      { allowedVersions: [] },
      { allowedVersions: { eslint: "not-a-semver-range" } },
      { allowedVersions: { "": "10" } },
    ];
    for (const value of invalid) {
      expect(() => parsePeerDependencyRules(value)).toThrowError(
        expect.objectContaining({ code: "ZYRK_POLICY_DENIED" }),
      );
    }
  });
});

describe("matchesPeerPattern and isPeerAllowedByRules", () => {
  it("supports exact names and linear wildcard matching", () => {
    expect(matchesPeerPattern("eslint", "eslint")).toBe(true);
    expect(matchesPeerPattern("eslint", "prettier")).toBe(false);
    expect(matchesPeerPattern("@babel/core", "@babel/*")).toBe(true);
    expect(matchesPeerPattern("@types/node", "@babel/*")).toBe(false);
    expect(matchesPeerPattern("anything", "*")).toBe(true);
    expect(matchesPeerPattern("eslint-plugin-react", "eslint-*-react")).toBe(
      true,
    );
    expect(matchesPeerPattern("eslint-plugin-vue", "eslint-*-react")).toBe(
      false,
    );
  });

  it("matches allowAny and bare or parent-scoped allowedVersions", () => {
    const unmet = {
      peer: "eslint",
      range: "^8 || ^9",
      found: "10.17.0",
      requiredBy: "eslint-plugin-react@7.37.5",
    };
    const scopedUnmet = {
      peer: "react",
      range: "^18",
      found: "19.3.1",
      requiredBy: "@scope/ui@2.1.0",
    };

    expect(isPeerAllowedByRules(unmet, { allowAny: ["eslint"] })).toBe(true);
    expect(isPeerAllowedByRules(unmet, { allowAny: ["eslint*"] })).toBe(true);
    expect(
      isPeerAllowedByRules(unmet, { allowedVersions: { eslint: "10" } }),
    ).toBe(true);
    expect(
      isPeerAllowedByRules(unmet, {
        allowedVersions: { "eslint-plugin-react>eslint": "10" },
      }),
    ).toBe(true);
    expect(
      isPeerAllowedByRules(unmet, {
        allowedVersions: { "eslint-plugin-react@7>eslint": "10" },
      }),
    ).toBe(true);
    expect(
      isPeerAllowedByRules(scopedUnmet, {
        allowedVersions: { "@scope/ui@2>react": "19" },
      }),
    ).toBe(true);

    // Non-matching ranges or parents remain active.
    expect(
      isPeerAllowedByRules(unmet, {
        allowedVersions: { "eslint-plugin-react@6>eslint": "10" },
      }),
    ).toBe(false);
    expect(
      isPeerAllowedByRules(unmet, {
        allowedVersions: { "eslint-plugin-jsx-a11y>eslint": "10" },
      }),
    ).toBe(false);
    expect(
      isPeerAllowedByRules(unmet, { allowedVersions: { eslint: "9" } }),
    ).toBe(false);

    const { active, waived } = filterUnmetPeers([unmet, scopedUnmet], {
      allowedVersions: { "eslint-plugin-react@7>eslint": "10" },
    });
    expect(waived).toBe(1);
    expect(active).toEqual([scopedUnmet]);
  });
});

describe("resolver and workspace peerDependencyRules integration", () => {
  it("waives a direct peer conflict when allowed by peerDependencyRules", async () => {
    const prov = provider({
      "eslint@10.17.0": {},
      "plugin@1.0.0": { peers: { eslint: "^9.0.0" } },
    });
    await expect(
      resolveRequirements({
        provider: prov,
        requirements: [
          { name: "eslint", spec: "^10.0.0" },
          { name: "plugin", spec: "^1.0.0" },
        ],
      }),
    ).rejects.toMatchObject({ code: "ZYRK_PEER_CONFLICT" });

    const graph = await resolveRequirements({
      provider: prov,
      requirements: [
        { name: "eslint", spec: "^10.0.0" },
        { name: "plugin", spec: "^1.0.0" },
      ],
      peerDependencyRules: {
        allowedVersions: { "plugin@1>eslint": "10" },
      },
    });
    expect(graph.unmetPeers).toBeUndefined();
    const plugin = graph.nodes.find((n) => n.name === "plugin")!;
    const eslint = graph.nodes.find((n) => n.name === "eslint")!;
    expect(plugin.peerBindings).toEqual([
      expect.objectContaining({ name: "eslint", target: eslint.key }),
    ]);
  });

  it("records deep workspace peer conflicts in unmetPeers and waives them with rules", async () => {
    const project: WorkspaceProject = {
      root: "/ws",
      manifestFingerprint: "fp1",
      importers: [
        {
          id: ".",
          directory: "/ws",
          source: {
            kind: "live-directory",
            projectContext: "ctx-ws",
            importer: ".",
          },
          manifest: {
            name: "ws-root",
            version: "0.0.0",
            private: true,
            workspaces: ["packages/*"],
            dependencies: {
              eslint: "^10.0.0",
              config: "^1.0.0",
            },
          },
        },
        {
          id: "packages/app",
          directory: "/ws/packages/app",
          source: {
            kind: "live-directory",
            projectContext: "ctx-ws",
            importer: "packages/app",
          },
          manifest: {
            name: "@ws/app",
            version: "1.0.0",
          },
        },
      ],
    };
    const prov = provider({
      "eslint@10.17.0": {},
      "config@1.0.0": { deps: { "eslint-plugin-import": "^2.32.0" } },
      "eslint-plugin-import@2.32.0": { peers: { eslint: "^9.0.0" } },
    });

    const graph = await resolveWorkspaceGraph(project, prov);
    expect(graph.unmetPeers).toEqual([
      {
        peer: "eslint",
        range: "^9.0.0",
        found: "10.17.0",
        requiredBy: "eslint-plugin-import@2.32.0",
      },
    ]);

    const waivedGraph = await resolveWorkspaceGraph(project, prov, {
      peerDependencyRules: {
        allowedVersions: { "eslint-plugin-import>eslint": "10" },
      },
    });
    expect(waivedGraph.unmetPeers).toBeUndefined();
  });
});

describe("renderPeerIssues", () => {
  it("groups unmet peers deterministically and strips control chars", () => {
    expect(renderPeerIssues([])).toBe("");
    const items = [
      {
        peer: "eslint",
        range: "^3 || ^4 || ^5 || ^6 || ^7 || ^8 || ^9",
        found: "10.17.0",
        requiredBy: "eslint-plugin-jsx-a11y@6.10.2",
      },
      {
        peer: "eslint",
        range: "^2 || ^3 || ^4 || ^5 || ^6 || ^7.2.0 || ^8 || ^9",
        found: "10.17.0",
        requiredBy: "eslint-plugin-import@2.32.0",
      },
    ];
    const plain = renderPeerIssues(items, { isTTY: true, color: false });
    expect(plain).not.toContain("\u001b");
    expect(plain).toContain("! Issues with peer dependencies found");
    expect(plain).toContain("✕ unmet peer eslint (found 10.17.0)");
    expect(plain).toContain(
      "├─ wanted ^2 || ^3 || ^4 || ^5 || ^6 || ^7.2.0 || ^8 || ^9",
    );
    expect(plain).toContain("eslint-plugin-import@2.32.0");
    expect(plain).toContain("└─ wanted ^3 || ^4 || ^5 || ^6 || ^7 || ^8 || ^9");
    expect(plain).toContain("eslint-plugin-jsx-a11y@6.10.2");
    expect(plain).toContain(
      "hint: Silence expected mismatches with zyrk.peerDependencyRules in package.json.",
    );

    const sanitized = renderPeerIssues(
      [
        {
          peer: "eslint",
          range: "^9",
          found: "10.17.0\x1b[2J",
          requiredBy: "plugin@1.0.0",
        },
      ],
      { isTTY: true, color: false },
    );
    expect(sanitized).not.toContain("\u001b");
    expect(sanitized).toContain("✕ unmet peer eslint (found 10.17.0 [2J)");

    const colored = renderPeerIssues(items, { isTTY: true, color: true });
    expect(colored).toContain("\u001b[33m!\u001b[0m");
    expect(colored).toContain("\u001b[31m✕\u001b[0m");
  });
});

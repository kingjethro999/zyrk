import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Packument } from "../src/fetch/registry.ts";
import { importNpmLock } from "../src/install/import-npm.ts";
import { unmetPeerSummary } from "../src/install/platform.ts";
import {
  resolveRequirements,
  type MetadataProvider,
} from "../src/resolve/resolver.ts";

const origin = "https://registry.example.com/";
const integrity = "sha512-" + Buffer.alloc(64, 1).toString("base64");

function provider(
  versions: Record<
    string,
    { deps?: Record<string, string>; peers?: Record<string, string> }
  >,
): MetadataProvider {
  return {
    origin,
    async packument(name: string): Promise<Packument> {
      const key = Object.keys(versions).find((k) => k.startsWith(`${name}@`))!;
      const version = key.slice(name.length + 1);
      const fake = versions[key]!;
      return {
        name,
        distTags: { latest: version },
        versions: {
          [version]: {
            name,
            version,
            dist: {
              tarball: `${origin}${name}-${version}.tgz`,
              integrity: `sha512-${createHash("sha512").update(name).digest("base64")}`,
            },
            ...(fake.deps ? { dependencies: fake.deps } : {}),
            ...(fake.peers ? { peerDependencies: fake.peers } : {}),
          },
        },
      };
    },
  };
}

describe("unmet peer dependencies", () => {
  it("keeps the tree's version for a deep conflict and reports it", async () => {
    // The portfolio case: eslint 9 at the root, a nested plugin wants <=8.
    const graph = await resolveRequirements({
      provider: provider({
        "eslint@9.0.0": {},
        "config@1.0.0": { deps: { utils: "^1.0.0" } },
        "utils@1.0.0": { peers: { eslint: "^8.0.0" } },
      }),
      requirements: [
        { name: "config", spec: "^1.0.0" },
        { name: "eslint", spec: "^9.0.0" },
      ],
    });
    const utils = graph.nodes.find((n) => n.name === "utils")!;
    const eslint = graph.nodes.find((n) => n.name === "eslint")!;
    expect(utils.peerBindings).toEqual([
      expect.objectContaining({ name: "eslint", target: eslint.key }),
    ]);
    expect(graph.unmetPeers).toEqual([
      {
        peer: "eslint",
        range: "^8.0.0",
        found: "9.0.0",
        requiredBy: "utils@1.0.0",
      },
    ]);
  });

  it("still refuses a conflict requested by a direct dependency", async () => {
    await expect(
      resolveRequirements({
        provider: provider({
          "eslint@9.0.0": {},
          "plugin@1.0.0": { peers: { eslint: "^8.0.0" } },
        }),
        requirements: [
          { name: "eslint", spec: "^9.0.0" },
          { name: "plugin", spec: "^1.0.0" },
        ],
      }),
    ).rejects.toMatchObject({ code: "ZYRK_PEER_CONFLICT" });
  });

  it("adopts npm's unmet peer selection from a lock but no other mismatch", () => {
    const doc = {
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { config: "^1.0.0", eslint: "^9.0.0" } },
        "node_modules/config": {
          version: "1.0.0",
          integrity,
          resolved: origin + "config.tgz",
          dependencies: { utils: "^1.0.0" },
        },
        "node_modules/utils": {
          version: "1.0.0",
          integrity,
          resolved: origin + "utils.tgz",
          peerDependencies: { eslint: "^8.0.0" },
        },
        "node_modules/eslint": {
          version: "9.0.0",
          integrity,
          resolved: origin + "eslint.tgz",
        },
      },
    };
    const requirements = { config: "^1.0.0", eslint: "^9.0.0" };
    const graph = importNpmLock(doc, requirements, origin);
    expect(graph.unmetPeers).toEqual([
      {
        peer: "eslint",
        range: "^8.0.0",
        found: "9.0.0",
        requiredBy: "utils@1.0.0",
      },
    ]);
    doc.packages["node_modules/config"].dependencies = { utils: "^2.0.0" };
    expect(() => importNpmLock(doc, requirements, origin)).toThrow(
      /disagrees with a manifest requirement/,
    );
  });

  it("summarizes unmet peers in one bounded, control-free line", () => {
    const item = (n: number) => ({
      peer: "eslint",
      range: "^8.0.0",
      found: "9.0.0",
      requiredBy: `p${n}\u001b[31m@1.0.0`,
    });
    expect(unmetPeerSummary([])).toBeUndefined();
    const line = unmetPeerSummary([1, 2, 3, 4, 5].map(item))!;
    expect(line).toMatch(
      /^5 unmet peer dependencies, installed as npm would: /,
    );
    expect(line).toContain("p1[31m@1.0.0 wants eslint@^8.0.0 (found 9.0.0)");
    expect(line).toContain("and 2 more");
    expect(line).not.toContain("\u001b");
  });
});

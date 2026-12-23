/**
 * Minimum release age: keep versions published too recently out of
 * dependency selection.
 *
 * Malicious releases are often found and removed soon after publishing, so a
 * short wait lowers the chance of selecting one. The gate wraps the metadata
 * the resolvers read and never touches how they walk a graph: a withheld
 * version is simply not on offer. It judges new selections only. Versions a
 * lockfile already records were accepted when that lock was written, and
 * re-judging them would break frozen and offline installs.
 *
 * User and project rules are evaluated independently and a version must
 * satisfy both, so a project can tighten the user's rule but not loosen it.
 */
import { compare, maxSatisfying, parse, valid } from "semver";
import { ZyrkError } from "../errors.ts";
import type { Packument, WithheldVersion } from "../fetch/registry.ts";
import { packageName } from "../util/common.ts";
import type { MetadataProvider } from "./resolver.ts";

const UNIT_MINUTES = { m: 1, h: 60, d: 1_440, w: 10_080 } as const;
/** Ten years. Anything larger is a unit mistake, not a policy. */
const MAX_MINUTES = 5_256_000;

type Exclusion = { scope: string } | { name: string; version?: string };

export type ReleaseAgeRule = {
  scope: "user" | "project";
  minutes: number;
  exclude: readonly Exclusion[];
};

export type ReleaseAgePolicy = {
  rules: readonly ReleaseAgeRule[];
  /** Reference time in epoch milliseconds, fixed for one operation. */
  now: number;
};

export type ReleaseTimesProvider = MetadataProvider & {
  publishTimes(name: string): Promise<Readonly<Record<string, string>>>;
};

export type GatedProvider = MetadataProvider & {
  /** Name the direct dependencies that would otherwise have been newer. */
  heldBack(
    nodes: ReadonlyArray<{ key: string; name: string; version: string }>,
    direct: ReadonlyArray<{ name: string; target: string; spec: string }>,
  ): string | undefined;
};

function readMinutes(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return undefined;
  const match = /^([0-9]{1,8})([mhdw])$/.exec(value);
  return match
    ? Number(match[1]) * UNIT_MINUTES[match[2] as keyof typeof UNIT_MINUTES]
    : undefined;
}

function readExclusion(value: unknown): Exclusion | undefined {
  if (typeof value !== "string") return undefined;
  const scope = /^(@[a-z0-9][a-z0-9._-]*)\/\*$/.exec(value)?.[1];
  if (scope !== undefined) return { scope };
  const at = value.indexOf("@", 1);
  const name = at < 0 ? value : value.slice(0, at);
  if (!packageName(name)) return undefined;
  if (at < 0) return { name };
  const version = value.slice(at + 1);
  return valid(version) === version ? { name, version } : undefined;
}

/** Read one policy table; undefined means it sets no active minimum. */
export function parseReleaseAgeRule(
  table: Readonly<Record<string, unknown>>,
  scope: ReleaseAgeRule["scope"],
  onInvalid: (message: string) => never,
): ReleaseAgeRule | undefined {
  const { minimumReleaseAge, minimumReleaseAgeExclude } = table;
  let minutes: number | undefined = 0;
  if (minimumReleaseAge !== undefined) {
    minutes = readMinutes(minimumReleaseAge);
    if (
      minutes === undefined ||
      !Number.isSafeInteger(minutes) ||
      minutes < 0 ||
      minutes > MAX_MINUTES
    )
      return onInvalid(
        'minimumReleaseAge must be whole minutes or a duration such as "12h", "3d" or "1w".',
      );
  }
  const raw = minimumReleaseAgeExclude ?? [];
  const exclude = Array.isArray(raw) ? raw.map(readExclusion) : [undefined];
  if (exclude.some((item) => item === undefined))
    return onInvalid(
      "minimumReleaseAgeExclude must list package names, name@exact-version entries, or @scope/* patterns.",
    );
  return minutes === 0
    ? undefined
    : { scope, minutes, exclude: exclude as Exclusion[] };
}

function excludes(
  rule: ReleaseAgeRule,
  name: string,
  version?: string,
): boolean {
  return rule.exclude.some((item) =>
    "scope" in item
      ? name.startsWith(`${item.scope}/`)
      : item.name === name &&
        (item.version === undefined || item.version === version),
  );
}

function formatMinutes(minutes: number): string {
  for (const unit of ["w", "d", "h"] as const)
    if (minutes % UNIT_MINUTES[unit] === 0)
      return `${minutes / UNIT_MINUTES[unit]}${unit}`;
  return `${minutes}m`;
}

/** Drop withheld versions and move the tags that named them. */
function withhold(
  doc: Packument,
  withheld: Readonly<Record<string, WithheldVersion>>,
): Packument {
  const versions = Object.create(null) as Packument["versions"];
  for (const [version, entry] of Object.entries(doc.versions))
    if (!Object.hasOwn(withheld, version)) versions[version] = entry;
  const candidates = Object.keys(versions)
    .filter((version) => valid(version) !== null)
    .sort((a, b) => compare(b, a));
  const distTags = Object.create(null) as Packument["distTags"];
  for (const [tag, target] of Object.entries(doc.distTags)) {
    if (!Object.hasOwn(withheld, target)) {
      distTags[tag] = target;
      continue;
    }
    // Only ever move backwards, and stay in the lane the tag was naming: a
    // stable tag never lands on a prerelease, and only `latest` may cross a
    // major version.
    const original = parse(target);
    if (original === null) continue;
    const eligible = candidates.filter((version) => {
      const candidate = parse(version)!;
      return (
        candidate.compare(original) < 0 &&
        candidate.prerelease.length > 0 === original.prerelease.length > 0 &&
        (tag === "latest" || candidate.major === original.major)
      );
    });
    const best =
      eligible.find((version) => !versions[version]!.deprecated) ?? eligible[0];
    if (best !== undefined) distTags[tag] = best;
  }
  return { ...doc, versions, distTags, withheld, publishedTags: doc.distTags };
}

/** Offer `provider`'s metadata without versions the policy withholds. */
export function gateReleaseAge(
  provider: ReleaseTimesProvider,
  policy: ReleaseAgePolicy,
  accepted: Iterable<{ name: string; version: string }> = [],
): GatedProvider {
  const known = new Set<string>();
  for (const { name, version } of accepted) known.add(`${name}@${version}`);
  const documents = new Map<string, Promise<Packument>>();
  const narrowed = new Map<string, Packument>();

  const rulesFor = (name: string, version?: string): ReleaseAgeRule[] =>
    version !== undefined && known.has(`${name}@${version}`)
      ? []
      : policy.rules.filter((rule) => !excludes(rule, name, version));

  const load = async (name: string): Promise<Packument> => {
    const doc = await provider.packument(name);
    const subject = Object.keys(doc.versions).filter(
      (version) => rulesFor(name, version).length > 0,
    );
    if (subject.length === 0) return doc;
    const longest = Math.max(...rulesFor(name).map((rule) => rule.minutes));
    // Abbreviated metadata has no per-version times, but `modified` bounds
    // them all. Most packages are settled here without the full document.
    if (
      doc.modified !== undefined &&
      Date.parse(doc.modified) <= policy.now - longest * 60_000
    )
      return doc;
    const times = await provider.publishTimes(name);
    if (!subject.some((version) => Object.hasOwn(times, version)))
      throw new ZyrkError(
        "ZYRK_POLICY_DENIED",
        `Cannot apply the minimum release age to ${name}: its registry reports no publish times.`,
        {
          detail: { name },
          remedy:
            "Use a registry that serves full npm metadata, or list the package or its @scope/* in minimumReleaseAgeExclude after reviewing it.",
        },
      );
    const withheld = Object.create(null) as Record<string, WithheldVersion>;
    for (const version of subject) {
      const publishedAt = Object.hasOwn(times, version)
        ? times[version]
        : undefined;
      const published =
        publishedAt === undefined ? NaN : Date.parse(publishedAt);
      const rule = rulesFor(name, version).find(
        ({ minutes }) => !(published <= policy.now - minutes * 60_000),
      );
      if (rule !== undefined)
        withheld[version] = {
          ...(Number.isNaN(published)
            ? {}
            : { publishedAt: new Date(published).toISOString() }),
          minimumAge: formatMinutes(rule.minutes),
          scope: rule.scope,
        };
    }
    if (Object.keys(withheld).length === 0) return doc;
    const result = withhold(doc, withheld);
    narrowed.set(name, result);
    return result;
  };
  const packument = (name: string): Promise<Packument> => {
    if (rulesFor(name).length === 0) return provider.packument(name);
    let pending = documents.get(name);
    if (pending === undefined) {
      pending = load(name);
      documents.set(name, pending);
    }
    return pending;
  };

  const { versionManifest } = provider;
  return {
    origin: provider.origin,
    ...(provider.originFor === undefined
      ? {}
      : { originFor: (name: string) => provider.originFor!(name) }),
    packument,
    ...(versionManifest === undefined
      ? {}
      : {
          versionManifest: async (name, version) => {
            // An exact pin is no exemption: it is how a compromised parent
            // names its payload.
            if (rulesFor(name, version).length > 0) {
              const denied = releaseAgeError(
                name,
                { kind: "exact", spec: version },
                await packument(name),
              );
              if (denied !== undefined) throw denied;
            }
            return versionManifest.call(provider, name, version);
          },
        }),
    heldBack(nodes, direct) {
      if (narrowed.size === 0) return undefined;
      const byKey = new Map(nodes.map((node) => [node.key, node]));
      const notes = new Set<string>();
      for (const edge of direct) {
        const node = byKey.get(edge.target);
        const doc = node && narrowed.get(node.name);
        if (doc?.withheld === undefined) continue;
        const { name, version } = node!;
        // `npm:real-name@range` aliases carry their range last.
        const spec = edge.spec.startsWith("npm:")
          ? edge.spec.slice(edge.spec.indexOf("@", 5) + 1)
          : edge.spec;
        const newer = Object.keys(doc.withheld).filter(
          (candidate) =>
            valid(candidate) !== null && compare(candidate, version) > 0,
        );
        const tagged = doc.publishedTags?.[spec];
        const best =
          tagged !== undefined && newer.includes(tagged)
            ? tagged
            : maxSatisfying(newer, spec);
        if (best) notes.add(`${name} ${best} (using ${version})`);
      }
      return notes.size === 0
        ? undefined
        : `Minimum release age held back newer versions: ${[...notes].sort().join(", ")}.`;
    },
  };
}

/**
 * The policy failure behind an empty selection, or undefined when the
 * registry itself has nothing that matches.
 */
export function releaseAgeError(
  name: string,
  requested: { kind: "exact" | "range" | "tag"; spec: string },
  doc: Packument,
): ZyrkError | undefined {
  if (doc.withheld === undefined) return undefined;
  const version =
    requested.kind === "exact"
      ? requested.spec
      : requested.kind === "tag"
        ? doc.publishedTags?.[requested.spec]
        : maxSatisfying(Object.keys(doc.withheld), requested.spec);
  if (!version || !Object.hasOwn(doc.withheld, version)) return undefined;
  const { publishedAt, minimumAge, scope } = doc.withheld[version]!;
  return new ZyrkError(
    "ZYRK_POLICY_DENIED",
    `${name}@${version} was published ${publishedAt ?? "at an unknown time"}, inside the ${minimumAge} minimum release age set by ${scope} policy, and no older version matches ${requested.spec}.`,
    {
      detail: { name, version, spec: requested.spec, minimumAge, scope },
      remedy: `Wait for the release to age, request an older version, or after reviewing it add "${name}@${version}" to minimumReleaseAgeExclude in ${scope === "user" ? "your zyrk user configuration" : "the zyrk section of the root package.json"}.`,
    },
  );
}

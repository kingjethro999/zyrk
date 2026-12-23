/** Report the declared licenses of installed packages from verified sources. */
import { readFile } from "node:fs/promises";
import { resolveStoreRoot } from "../config/paths.ts";
import { ZyrkError } from "../errors.ts";
import { Store } from "../store/layout.ts";
import { readSourceManifest } from "../store/manifests.ts";
import { objectPathFor } from "../store/objects.ts";
import { isPlainObject } from "../util/common.ts";
import { sha512Hex } from "../util/hash.ts";
import {
  emit,
  installedNodes,
  type LoadedExtension,
  type ProjectCommandOptions,
  type State,
} from "./project-inspect.ts";

const UNKNOWN = "UNKNOWN";
const READ_CONCURRENCY = 32;

/** Package metadata is untrusted: keep it to one short, printable line. */
function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, 200);
  return line === "" ? undefined : line;
}

/**
 * The license a package.json declares. Understands the deprecated object and
 * `licenses` array forms still present in older packages. This reports the
 * declaration; it does not inspect license texts.
 */
export function licenseOf(manifest: unknown): string {
  if (!isPlainObject(manifest)) return UNKNOWN;
  const one = (value: unknown): string | undefined =>
    clean(isPlainObject(value) ? value.type : value);
  const { license, licenses } = manifest;
  const declared =
    one(license) ??
    (Array.isArray(licenses) ? licenses : [licenses])
      .map(one)
      .filter((item) => item !== undefined)
      .join(" OR ");
  return declared === "" ? UNKNOWN : declared;
}

async function readDeclaration(
  store: Store,
  node: { name: string; version: string; source: string },
): Promise<string> {
  const { manifest } = await readSourceManifest(store, node.source);
  const entry = manifest.entries.find((item) => item.path === "package.json");
  if (entry?.type !== "file") return UNKNOWN;
  const corrupt = (): ZyrkError =>
    new ZyrkError(
      "ZYRK_STORE_CORRUPT",
      `Cannot report the license of ${node.name}@${node.version}: its stored package.json is missing or changed.`,
      { remedy: "Run zyrk repair, then retry." },
    );
  let bytes: Buffer;
  try {
    bytes = await readFile(objectPathFor(store, entry.objectId));
  } catch {
    throw corrupt();
  }
  if (sha512Hex(bytes) !== entry.innerDigest) throw corrupt();
  try {
    return licenseOf(JSON.parse(bytes.toString("utf8")));
  } catch {
    return UNKNOWN;
  }
}

export async function reportLicenses(
  options: ProjectCommandOptions,
  state: State,
  extension: LoadedExtension,
): Promise<number> {
  // Peer contexts share a source; live workspace members have none.
  const sources = new Map(
    installedNodes(state, extension)
      .filter(([, node]) => !node.source.startsWith("workspace:"))
      .map(([, node]) => [node.source, node]),
  );
  const store = await Store.open({
    root: resolveStoreRoot({ env: options.env }).root,
  });
  const pending = [...sources.values()];
  const groups = new Map<string, Array<{ name: string; version: string }>>();
  await Promise.all(
    Array.from({ length: READ_CONCURRENCY }, async () => {
      for (let node = pending.pop(); node; node = pending.pop()) {
        const license = await readDeclaration(store, node);
        const packages = groups.get(license) ?? [];
        groups.set(license, packages);
        packages.push({ name: node.name, version: node.version });
      }
    }),
  );
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const licenses = [...groups]
    .sort(([a], [b]) => order(a, b))
    .map(([license, packages]) => ({
      license,
      packages: packages.sort(
        (a, b) => order(a.name, b.name) || order(a.version, b.version),
      ),
    }));
  emit(
    options,
    { licenses },
    licenses
      .map(
        ({ license, packages }) =>
          `${license} (${packages.length})\n${packages.map((item) => `  ${item.name}@${item.version}`).join("\n")}`,
      )
      .join("\n") || "No installed registry dependencies.",
  );
  return 0;
}

/** Normalize npm's historical engine arrays without weakening modern map checks. */
import { validRange } from "semver";

export function normalizeEngineConstraints(
  value: unknown,
  invalid: () => never,
): Record<string, string> {
  const engines = Object.create(null) as Record<string, string>;
  if (Array.isArray(value)) {
    for (const item of value) {
      const match =
        typeof item === "string"
          ? /^([a-z][a-z0-9._-]*)\s+(.+)$/.exec(item)
          : null;
      if (
        !match ||
        Object.hasOwn(engines, match[1]!) ||
        validRange(match[2]!) === null
      )
        return invalid();
      engines[match[1]!] = match[2]!;
    }
    return engines;
  }
  if (typeof value !== "object" || value === null) return invalid();
  for (const [key, item] of Object.entries(value)) {
    if (
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      typeof item !== "string" ||
      validRange(item) === null
    ) {
      return invalid();
    }
    engines[key] = item;
  }
  return engines;
}

/** Shared validation helpers for manifest script policies. */
import { isPlainObject } from "../util/common.ts";

export type ScriptPolicy = {
  default?: "deny";
  allow?: string[];
  deny?: string[];
};

export function validateScriptPolicy(
  table: unknown,
  onInvalid: (message: string) => never,
): ScriptPolicy | undefined {
  if (table === undefined) return undefined;
  if (
    !isPlainObject(table) ||
    Object.keys(table).some((k) => !["default", "allow", "deny"].includes(k)) ||
    (table.default !== undefined && table.default !== "deny") ||
    [table.allow, table.deny].some(
      (v) =>
        v !== undefined &&
        (!Array.isArray(v) || v.some((x) => typeof x !== "string")),
    )
  ) {
    onInvalid("Unsupported script policy cannot be enforced safely.");
  }
  return table as ScriptPolicy;
}

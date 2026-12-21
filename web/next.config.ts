// Managed by explicit zyrk next --turbopack; original configuration is preserved.
import path from "node:path";
import { fileURLToPath } from "node:url";
import original from "./next.config.zyrk-original";
import withZyrkTurbopack from "./next.config.zyrk-turbopack.cjs";

export default withZyrkTurbopack(
  original,
  path.dirname(fileURLToPath(import.meta.url)),
);

// Local paths are discovered at Next startup, never committed into configuration.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const canonical = (value) => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined ||
        typeof item === "function" ||
        typeof item === "symbol"
          ? "null"
          : canonical(item),
      )
      .join(",")}]`;
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (
      entry === undefined ||
      typeof entry === "function" ||
      typeof entry === "symbol"
    ) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonical(entry)}`);
  }
  return `{${parts.join(",")}}`;
};
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
};
module.exports = (configuration, directory) => async (phase, context) => {
  if (process.platform === "win32")
    throw new Error(
      "zyrk Turbopack Windows support has not passed its compatibility gate.",
    );
  const project = fs.realpathSync(directory);
  const state = JSON.parse(
    fs.readFileSync(
      path.join(project, "node_modules/.zyrk/install-state.json"),
      "utf8",
    ),
  );
  if (
    state.schemaVersion !== 1 ||
    state.readiness !== "ready" ||
    state.linker !== "shared" ||
    typeof state.storeRoot !== "string" ||
    !path.isAbsolute(state.storeRoot)
  )
    throw new Error(
      "zyrk Turbopack requires a ready shared installation; run zyrk install.",
    );
  const lock = JSON.parse(
    fs.readFileSync(path.join(project, "package-lock.json"), "utf8"),
  );
  if (
    crypto.createHash("sha512").update(canonical(lock)).digest("hex") !==
    state.lockDigest
  )
    throw new Error(
      "zyrk Turbopack installation and lock disagree; run zyrk install.",
    );
  const next = fs.realpathSync(path.join(project, "node_modules/next"));
  const version = JSON.parse(
    fs.readFileSync(path.join(next, "package.json"), "utf8"),
  ).version;
  if (
    typeof version !== "string" ||
    !/^16\.(?:[4-9]|[1-9][0-9]+)\.[0-9]+$/.test(version)
  )
    throw new Error(
      "zyrk Turbopack additional roots require stable Next.js 16.4.x through 16.x.",
    );
  const store = fs.realpathSync(path.join(state.storeRoot, "realizations"));
  const direct =
    Array.isArray(state.direct) &&
    state.direct.find((edge) => edge.name === "next");
  if (
    !direct ||
    fs.realpathSync(direct.target) !== next ||
    !inside(store, next) ||
    inside(project, store) ||
    inside(store, project)
  )
    throw new Error(
      "zyrk Turbopack requires the recorded external shared dependency projection.",
    );
  const resolved = await (typeof configuration === "function"
    ? configuration(phase, context)
    : configuration);
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved))
    throw new Error("The original Next configuration must return an object.");
  const roots = resolved.experimental?.turbopackAdditionalRoots || {};
  if (roots.zyrkStore && fs.realpathSync(roots.zyrkStore.path) !== store)
    throw new Error(
      "The existing zyrkStore Turbopack root conflicts with the installed store.",
    );
  return {
    ...resolved,
    turbopack: { ...resolved.turbopack, root: project },
    experimental: {
      ...resolved.experimental,
      turbopackAdditionalRoots: { ...roots, zyrkStore: { path: store } },
    },
  };
};

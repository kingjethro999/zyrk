/**
 * Logging for humans goes to stderr; command results go to stdout (the CLI
 * layer owns result rendering). Nothing here ever prints a credential
 * (SPEC 15.4): all strings pass through redaction.
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // key=value pairs common in registry configuration and URLs (supports optional
  // whitespace around '=' and quoted values without mangling benign `key=`).
  [
    /((?:_authToken|_auth|_password|password|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|private[_-]?key|secret[_-]?key|access[_-]?key|passphrase|credential|token|secret)\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^&\s"']+)/gi,
    "$1***",
  ],
  // Quoted fields in rendered JSON or configuration snippets, including scoped
  // npmrc keys like "//registry.npmjs.org/:_authToken".
  [
    /(["'](?:[^"']*:)?(?:_authToken|_auth|_password|password|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|apiKey|private[_-]?key|privateKey|passphrase|credential|jwt|token|secret|authorization|cookie|x-api-key|x-auth-token)["']\s*:\s*["'])(?:\\.|[^"'\\])*(["'])/gi,
    "$1***$2",
  ],
  [
    /((?:authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)[^\r\n]+/gi,
    "$1***",
  ],
  // npm tokens
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, "npm_***"],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "***"],
  // Authorization header values and bare bearer tokens
  [/\b(Bearer)\s+[A-Za-z0-9._~+/%:-]+=*/gi, "$1 ***"],
  // GitHub classic & fine-grained PATs
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "***"],
];

/** Safe ordinary diagnostics: URLs are never a channel for auth or signed queries. */
export function redactSecrets(text: string): string {
  let out = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, (raw) => {
    try {
      const url = new URL(raw);
      if (url.protocol === "file:") return "[local path]";
      url.username = "";
      url.password = "";
      if (url.search) url.search = "?redacted";
      url.hash = "";
      return url.href;
    } catch {
      return "[redacted URL]";
    }
  });
  for (const [pattern, replacement] of SECRET_PATTERNS)
    out = out.replace(pattern, replacement);
  out = out.replace(/(^|[\s("'=])\\\\[^\s"'<>),]*/g, "$1[local path]");
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 ***");
  // URLs have already been cleaned; preserve their paths while hiding local paths.
  out = out.replace(
    /(^|[\s("'=])(?:[A-Za-z]:[\\/]|\/)[^\s"'<>),]*/g,
    "$1[local path]",
  );
  return out.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

/** Sanitize nested output without inspecting Error causes or invoking toJSON. */
export function sanitizeDiagnostic(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value))
    return value.map((entry) => sanitizeDiagnostic(entry, seen));
  const safe = Object.create(null) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "cause" || key === "stack") continue;
    if (key === "__proto__" || key === "constructor" || key === "prototype")
      continue;
    safe[redactSecrets(key)] =
      /(?:authorization|cookie|password|token|secret|(?:^|_)auth$|private[_-]?key|api[_-]?key|x-api-key|x-auth-token|credential|passphrase|\bjwt\b)/i.test(
        key,
      )
        ? "***"
        : sanitizeDiagnostic(entry, seen);
  }
  return safe;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export type Logger = {
  level: LogLevel;
  debug(message: string, detail?: Record<string, unknown>): void;
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
  error(message: string, detail?: Record<string, unknown>): void;
};

export function createLogger(
  options: { level?: LogLevel; stream?: NodeJS.WritableStream } = {},
): Logger {
  const level = options.level ?? "info";
  const stream = options.stream ?? process.stderr;

  const emit = (
    at: LogLevel,
    message: string,
    detail?: Record<string, unknown>,
  ): void => {
    if (LEVEL_ORDER[at] < LEVEL_ORDER[level]) return;
    let line = message;
    if (detail !== undefined) {
      const rendered = Object.entries(
        sanitizeDiagnostic(detail) as Record<string, unknown>,
      )
        .map(([key, value]) => `${key}=${renderValue(value)}`)
        .join(" ");
      if (rendered !== "") line += ` (${rendered})`;
    }
    stream.write(`${redactSecrets(line)}\n`);
  };

  return {
    level,
    debug: (message, detail) => emit("debug", message, detail),
    info: (message, detail) => emit("info", message, detail),
    warn: (message, detail) => emit("warn", message, detail),
    error: (message, detail) => emit("error", message, detail),
  };
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "[unrenderable]";
  }
}

/** A logger that drops everything; for tests and library use. */
export const silentLogger: Logger = {
  level: "error",
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

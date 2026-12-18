/** Native commands emit stable codes. Plugins may supply additional ones. */
export type AppErrorPayload = {
  code: string;
  message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function fromCodeMessage(
  code: unknown,
  message: unknown,
): AppErrorPayload | null {
  if (typeof code !== "string" || code.length === 0) return null;
  return { code, message: String(message ?? code) };
}

/**
 * Normalize invoke errors, event payloads, plugin throws, and junk into
 * `{ code, message }`. Single choke point for FE control flow and UI.
 */
export function parseAppError(err: unknown): AppErrorPayload {
  if (err == null) {
    return { code: "unknown", message: "unknown error" };
  }

  if (err instanceof Error) err = err.message;
  if (typeof err === "string")
    return tryParseJsonObject(err) ?? classifyLegacyString(err);

  // Structured AppError / nested Tauri shapes.
  if (isRecord(err)) {
    for (const candidate of [err, err.error, err.data, err.payload]) {
      if (!isRecord(candidate)) continue;
      const parsed = fromCodeMessage(candidate.code, candidate.message);
      if (parsed) return parsed;
    }
    if (typeof err.message === "string") return parseAppError(err.message);
  }

  return { code: "unknown", message: String(err) };
}

function tryParseJsonObject(text: string): AppErrorPayload | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!isRecord(value)) return null;
    return fromCodeMessage(value.code, value.message);
  } catch {
    return null;
  }
}

/** Best-effort for leftover plain strings (tests, plugins, old mocks). */
function classifyLegacyString(message: string): AppErrorPayload {
  const msg = message.trim();
  if (msg === "cancelled" || msg.endsWith(": cancelled")) {
    return { code: "cancelled", message: "cancelled" };
  }
  const lower = msg.toLowerCase();
  if (lower.includes("already processing")) {
    return { code: "busy", message: msg };
  }
  if (lower.includes("download already in progress")) {
    return { code: "download_busy", message: msg };
  }
  if (lower.includes("sha-256 mismatch")) {
    return { code: "model_corrupt", message: msg };
  }
  if (lower.includes("out of memory") || lower.includes("bad_alloc")) {
    return { code: "oom", message: msg };
  }
  return { code: "unknown", message: msg || "unknown error" };
}

/** Older inference events identify cancellation only in their message. */
export function parseInferenceError(payload: {
  message: string;
  code?: string;
}): AppErrorPayload {
  const error = parseAppError(payload);
  return error.message === "cancelled"
    ? { code: "cancelled", message: error.message }
    : error;
}

import i18n from "../i18n";
import { epLabel } from "./epLabel";
import { ERROR_CODES } from "./parseAppError";

export type ErrorCopy = {
  title: string;
  body?: string;
};

/** FE-owned primary copy for stable error codes (wire `message` stays technical). */
function catalogErrorCopy(code: string): ErrorCopy | undefined {
  const titleKey = `errors.${code}.title`;
  if (!i18n.exists(titleKey)) return undefined;
  const copy: ErrorCopy = { title: i18n.t(titleKey) };
  const bodyKey = `errors.${code}.body`;
  if (i18n.exists(bodyKey)) {
    copy.body = i18n.t(bodyKey);
  }
  return copy;
}

/** Strip internal Display prefixes and collapse whitespace for unmapped fallbacks. */
export function sanitizeTechnicalMessage(message: string): string {
  let s = message.trim();
  s = s.replace(
    /^(inference|model|gpu detection|pipeline|image io|dialog|config|io|serde) error:\s*/i,
    "",
  );
  s = s.replace(/\s+/g, " ");
  if (s.length > 160) {
    s = `${s.slice(0, 157)}…`;
  }
  return s;
}

/**
 * Primary UI copy for a catalog code. Unmapped codes use a sanitized technical
 * message so the user still sees something useful.
 */
export function formatError(code: string, message: string): ErrorCopy {
  if (code === ERROR_CODES.cancelled) {
    return { title: i18n.t("errors.cancelled.title") };
  }
  const entry = catalogErrorCopy(code);
  if (entry) {
    // Catalog `unknown` keeps the generic title but surfaces sanitized detail.
    if (code === ERROR_CODES.unknown) {
      const sanitized = sanitizeTechnicalMessage(message);
      return {
        title: entry.title,
        body: sanitized && sanitized !== entry.title ? sanitized : entry.body,
      };
    }
    return { title: entry.title, body: entry.body };
  }
  const sanitized = sanitizeTechnicalMessage(message);
  return {
    title: sanitized || i18n.t("errors.unknown.title"),
  };
}

/** GPU→CPU fallback, as sent in the `inference:fallback` event. */
export type FallbackInfo = { from_ep: string; to_ep: string; reason?: string };

/**
 * Sticky notice when a job fell back to CPU and still completed: the GPU ran
 * out of memory (`oom`), or the GPU provider doesn't work here (`unavailable`).
 */
export function formatFallbackNotice(
  fromEp: string,
  toEp: string,
  reason?: string,
): ErrorCopy {
  const from = epLabel(fromEp);
  const to = epLabel(toEp);
  const bodyKey =
    reason === "unavailable"
      ? "errors.fallback.unavailableBody"
      : "errors.fallback.body";
  return {
    title: i18n.t("errors.fallback.title"),
    body: i18n.t(bodyKey, { from, to }),
  };
}

/** One-line advice for a GPU provider that failed its startup check. */
export function formatUnavailableEp(ep: string, kind: string): string {
  const hintKey = `settings.epUnavailable.${kind}`;
  const hint = i18n.exists(hintKey)
    ? i18n.t(hintKey)
    : i18n.t("settings.epUnavailable.other");
  return i18n.t("settings.epUnavailable.line", { ep: epLabel(ep), hint });
}

function notice(key: string, detail?: string, version?: string): ErrorCopy {
  return {
    title: i18n.t(`errors.${key}.title`, { version }),
    body: detail || i18n.t(`errors.${key}.body`),
  };
}

export const formatFirstRunGpuDegradeNotice = () => notice("firstRunGpu");
export const formatModelsUnavailableNotice = () => notice("modelsUnavailable");
export const formatDownloadCancelUnconfirmedNotice = () =>
  notice("downloadCancelUnconfirmed");
export const formatRevealFailedNotice = () => notice("revealFailed");
export const formatUpToDateCopy = () => notice("upToDate");
export const formatUpdateAvailableNotice = (version: string) =>
  notice("updateAvailable", undefined, version);
export const formatUpdateCheckFailedCopy = (detail?: string) =>
  notice("updateCheckFailed", detail);
export const formatUpdateInstallFailedCopy = (detail?: string) =>
  notice("updateInstallFailed", detail);

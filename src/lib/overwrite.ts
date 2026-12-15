import { message } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";

export async function shouldProceedWithOverwrite(
  outputPath: string,
  exists: (path: string) => Promise<boolean>,
  ask: (message: string) => Promise<boolean>,
): Promise<boolean> {
  if (!(await exists(outputPath))) return true;
  return ask(i18n.t("overwrite.singleAsk", { path: outputPath }));
}

export type BatchOverwriteChoice = "overwrite_all" | "skip_existing" | "cancel";

export type BatchOverwriteChooser = (info: {
  count: number;
}) => Promise<BatchOverwriteChoice>;

/**
 * When any derived outputs already exist, ask once for the whole run.
 * Returns overwrite_all when none exist (no dialog).
 */
export async function resolveBatchOverwrite(
  outputPaths: string[],
  exists: (path: string) => Promise<boolean>,
  choose: BatchOverwriteChooser,
): Promise<BatchOverwriteChoice> {
  let count = 0;
  for (const path of outputPaths) {
    if (await exists(path)) count++;
  }
  return count ? choose({ count }) : "overwrite_all";
}

export const prodBatchOverwriteChooser: BatchOverwriteChooser = async ({
  count,
}) => {
  const overwriteAll = i18n.t("overwrite.overwriteAll");
  const skipExisting = i18n.t("overwrite.skipExisting");
  const result = await message(i18n.t("overwrite.batchBody", { count }), {
    title: i18n.t("overwrite.batchTitle"),
    kind: "warning",
    buttons: {
      yes: overwriteAll,
      no: skipExisting,
      cancel: i18n.t("common.cancel"),
    },
  });

  // Custom buttons return the label string; also accept defaults defensively.
  if (result === overwriteAll || result === "Yes") return "overwrite_all";
  if (result === skipExisting || result === "No") return "skip_existing";
  return "cancel";
};

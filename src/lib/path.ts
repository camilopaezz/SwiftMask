/** Prefer Windows separators when either path looks Windows-like. */
function pathSeparator(...paths: (string | null | undefined)[]): string {
  return paths.some((p) => p && (p.includes("\\") || /^[A-Za-z]:/.test(p)))
    ? "\\"
    : "/";
}

/**
 * Stable key for queue dedup across separator styles and Windows case.
 * Linux paths stay case-sensitive; Windows-like paths are lowercased.
 */
export function normalizePathKey(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const key =
    normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  return pathSeparator(path) === "\\" ? key.toLowerCase() : key;
}

function lastSeparator(path: string) {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
}

function parentDir(path: string): string {
  const lastSep = lastSeparator(path);
  if (lastSep < 0) return ".";
  if (lastSep === 0) return path.slice(0, 1);
  return path.slice(0, lastSep);
}

export function baseName(path: string): string {
  return path.slice(lastSeparator(path) + 1);
}

export type ProcessSettings = { mode: string; outputDir: string | null };

export function imageOutput(
  {
    inputPath,
    defaultOutputDir,
  }: { inputPath: string; defaultOutputDir?: string | null },
  { outputDir: configured, mode }: ProcessSettings,
  folderDir?: string | null,
) {
  const outputDir = defaultOutputDir
    ? (configured ?? defaultOutputDir)
    : (folderDir ?? configured);
  return {
    outputDir,
    outputPath: deriveOutputPath(inputPath, outputDir, mode),
  };
}

/** Sibling `{folderName}-nobg` next to the opened folder. */
export function deriveFolderOutputDir(folderPath: string): string {
  const trimmed = folderPath.replace(/[\\/]+$/, "");
  const name = baseName(trimmed);
  const parent = parentDir(trimmed);
  const sep = pathSeparator(folderPath);
  return `${parent}${sep}${name}-nobg`;
}

export function deriveOutputPath(
  inputPath: string,
  outputDir: string | null,
  modelId: string,
): string {
  const dir = outputDir ?? parentDir(inputPath);
  const file = baseName(inputPath);
  const dot = file.lastIndexOf(".");
  const stem = dot >= 0 ? file.slice(0, dot) : file;
  const sep = pathSeparator(inputPath, outputDir);
  return `${dir.replace(/[\\/]+$/, "")}${sep}${stem}-nobg-${modelId}.png`;
}

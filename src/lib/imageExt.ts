export const IMAGE_PICKER_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "bmp"];

export function isImageFile(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_PICKER_EXTENSIONS.includes(path.slice(dot + 1).toLowerCase());
}

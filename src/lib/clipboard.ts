/** Resolves to false when the browser refuses or has no clipboard, as on plain HTTP; never rejects. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText !== "function") return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

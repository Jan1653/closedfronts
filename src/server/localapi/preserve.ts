import fs from "fs";

/**
 * Called when a data file could not be loaded. A missing file is the normal
 * first run. Anything else — a read error, broken JSON, an unexpected shape —
 * used to be treated the same way: start empty, and the next save replaced
 * every account, clan or map on disk. Set the file aside first, so nothing is
 * lost and it can be repaired by hand.
 */
export function preserveUnreadable(filePath: string, err?: unknown): void {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return;
  if (!fs.existsSync(filePath)) return;
  const backup = `${filePath}.unreadable-${Date.now()}`;
  try {
    fs.copyFileSync(filePath, backup);
    console.error(
      `[localapi] ${filePath} could not be loaded; kept a copy at ${backup} and starting empty`,
    );
  } catch (copyErr) {
    console.error(
      `[localapi] ${filePath} could not be loaded AND could not be backed up: ${String(copyErr)}`,
    );
  }
}

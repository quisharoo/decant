import { Database } from "bun:sqlite";
import { cpSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const CURSOR_DESKTOP_FIXTURE_USER_DIR = join(
  import.meta.dir,
  "..",
  "fixtures",
  "cursor-desktop",
  "User",
);

export function buildCursorDesktopUser(userDir: string): void {
  cpSync(CURSOR_DESKTOP_FIXTURE_USER_DIR, userDir, { recursive: true });
  for (const file of readdirSync(userDir, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith("state.sql")) continue;
    const sqlPath = join(userDir, file);
    const db = new Database(join(dirname(sqlPath), "state.vscdb"), { create: true, strict: true });
    try {
      db.exec(readFileSync(sqlPath, "utf8"));
    } finally {
      db.close();
    }
    rmSync(sqlPath);
  }
}

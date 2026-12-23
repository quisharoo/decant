import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorDesktopParity } from "../scripts/cursor-desktop-parity.ts";
import {
  buildCursorDesktopUser,
  CURSOR_DESKTOP_FIXTURE_USER_DIR,
} from "./cursor-desktop-fixture.ts";

const rootDir = mkdtempSync(join(tmpdir(), "decant-cursor-parity-"));
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

describe("Cursor editor parity report", () => {
  test("agrees with the fixture and prints no transcript text, paths or IDs", () => {
    const userDir = join(rootDir, "User");
    buildCursorDesktopUser(userDir);
    const report = cursorDesktopParity(userDir);
    expect(report.checks.every((check) => check.ok)).toBe(true);
    expect(report.database).toMatchObject({
      composers: 3,
      composersWithHeaders: 2,
      bubbleRowsUnlisted: 1,
    });
    expect(report.decant).toMatchObject({ sessionsListed: 2, messages: 6, mcpToolCalls: 1 });

    const printed = JSON.stringify(report);
    const sql = readdirSync(CURSOR_DESKTOP_FIXTURE_USER_DIR, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".sql"))
      .map((file) => readFileSync(join(CURSOR_DESKTOP_FIXTURE_USER_DIR, file), "utf8"))
      .join("\n");
    const strings = [...sql.matchAll(/:\s*\\?"([^"\\]{4,})\\?"/g)].map(
      (match) => match[1] as string,
    );
    expect(strings.length).toBeGreaterThan(10);
    for (const value of strings) {
      expect(printed).not.toContain(value);
    }
  });
});

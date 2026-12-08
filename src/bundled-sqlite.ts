import { createRequire } from "node:module";

type BunDatabase = { query(sql: string): { all(): unknown[] }; close(): void };

/**
 * The rows of a read-only query of an agent's SQLite database (Codex's state, OpenCode's
 * store), as the JSON text `sqlite3 -json` prints, read with the SQLite Bun carries. Windows
 * has no sqlite3 command, and the CLI there is a Bun binary; elsewhere this answers null and
 * the callers ask sqlite3 as before. Null too when the file cannot be read.
 */
export function bundledSqliteJson(database: string, sql: string): string | null {
  if (process.platform !== "win32" || !process.versions.bun) return null;
  try {
    const { Database } = createRequire(import.meta.url)("bun:sqlite") as { Database: new (path: string, options: { readonly: boolean }) => BunDatabase };
    const db = new Database(database, { readonly: true });
    try {
      const rows = db.query(sql).all();
      // sqlite3 -json prints nothing for no rows.
      return rows.length > 0 ? JSON.stringify(rows) : "";
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

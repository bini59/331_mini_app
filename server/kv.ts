import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export const MAX_KV_KEY_LENGTH = 128;
export const MAX_KV_VALUE_BYTES = 1024 * 1024; // 1 MiB

const KV_KEY_RE = /^[a-zA-Z0-9._:-]+$/;

export interface KvEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

export class KvInvalidKeyError extends Error {
  constructor(message = "Invalid KV key") {
    super(message);
    this.name = "KvInvalidKeyError";
  }
}

export class KvValueTooLargeError extends Error {
  constructor(maxBytes = MAX_KV_VALUE_BYTES) {
    super(`Value exceeds maximum size of ${maxBytes} bytes`);
    this.name = "KvValueTooLargeError";
  }
}

export function isValidKvKey(key: string): boolean {
  if (key.length < 1 || key.length > MAX_KV_KEY_LENGTH) {
    return false;
  }
  if (key === "." || key === "..") {
    return false;
  }
  return KV_KEY_RE.test(key);
}

interface KvRow {
  key: string;
  value: string;
  updated_at: number;
}

function rowToEntry(row: KvRow): KvEntry {
  return {
    key: String(row.key),
    value: JSON.parse(String(row.value)) as unknown,
    updatedAt: Number(row.updated_at),
  };
}

export class KvStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly listStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly upsertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private closed = false;

  constructor(dataDir: string) {
    const resolvedDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    this.dbPath = path.join(resolvedDir, "miniapp.db");

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        app_name TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (app_name, key)
      );
    `);

    this.listStmt = this.db.prepare(
      "SELECT key, value, updated_at FROM kv WHERE app_name = ? ORDER BY key ASC",
    );
    this.getStmt = this.db.prepare(
      "SELECT key, value, updated_at FROM kv WHERE app_name = ? AND key = ?",
    );
    this.upsertStmt = this.db.prepare(`
      INSERT INTO kv (app_name, key, value, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(app_name, key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    this.deleteStmt = this.db.prepare("DELETE FROM kv WHERE app_name = ? AND key = ?");
  }

  getJournalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode;").get() as
      | Record<string, unknown>
      | undefined;
    return String(row?.journal_mode ?? "");
  }

  list(appName: string): KvEntry[] {
    const rows = this.listStmt.all(appName) as unknown as KvRow[];
    return rows.map(rowToEntry);
  }

  get(appName: string, key: string): KvEntry | null {
    if (!isValidKvKey(key)) {
      throw new KvInvalidKeyError();
    }
    const row = this.getStmt.get(appName, key) as unknown as KvRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  set(appName: string, key: string, value: unknown): KvEntry {
    if (!isValidKvKey(key)) {
      throw new KvInvalidKeyError();
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new TypeError("KV value must be JSON-serializable");
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_KV_VALUE_BYTES) {
      throw new KvValueTooLargeError(MAX_KV_VALUE_BYTES);
    }
    const updatedAt = Date.now();
    this.upsertStmt.run(appName, key, serialized, updatedAt);
    return { key, value, updatedAt };
  }

  delete(appName: string, key: string): boolean {
    if (!isValidKvKey(key)) {
      throw new KvInvalidKeyError();
    }
    const result = this.deleteStmt.run(appName, key);
    return Number(result.changes) > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

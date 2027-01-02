import { Database } from "bun:sqlite";
import { restrictPrivateFile } from "../os";
import type { SqlDriver, SqlStatement, SqlTransactionMode, SqlValue } from "./driver";

export class BunSqlDriver implements SqlDriver {
  private readonly db: Database;
  readonly supportsOctetLength: boolean;

  constructor(file: string) {
    if (file !== ":memory:") {
      // SQLite gives new -wal and -shm files the database file's mode, so a 0600 database keeps
      // its sidecars private. Sidecars left by an older build are narrowed here too.
      restrictPrivateFile(file, { create: true });

      for (const sidecar of ["-wal", "-shm", "-journal"]) {
        restrictPrivateFile(file + sidecar, { create: false });
      }
    }

    this.db = new Database(file, { create: true });
    this.supportsOctetLength =
      this.db.query("SELECT 1 FROM pragma_function_list WHERE name='octet_length'").get() !== null;
  }

  query<Row = Record<string, SqlValue>, Params extends SqlValue[] = SqlValue[]>(
    sql: string,
  ): SqlStatement<Row, Params> {
    return this.db.query<Row, SqlValue[]>(sql);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  transaction<T>(callback: () => T, mode: SqlTransactionMode): T {
    return this.db.transaction(callback)[mode]();
  }

  close(): void {
    this.db.close();
  }
}

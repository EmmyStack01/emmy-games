// A small stand-in for Cloudflare D1 built on Node's own SQLite (node:sqlite), so the tests run real SQL
// (partial unique indexes, CHECKs, transactions) with no dependencies. It copies the parts of the D1
// binding API the backend uses: prepare().bind().first()/all()/run(), and batch() as ONE transaction
// that rolls back if any statement fails. Every call yields to the event loop first, so concurrent
// requests really do interleave between their reads and writes.
//
// It is NOT D1: scripts/d1-compat/run.mjs runs the same contract against real (local) D1 via Wrangler.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const MIGRATION_SQL = fs.readFileSync(path.join(ROOT, 'migrations', '0001_purchases.sql'), 'utf8');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const isQuery = (sql) => /^\s*select\b/i.test(sql);

export function createD1({ migrate = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  if (migrate) sqlite.exec(MIGRATION_SQL);
  const fault = { match: null };

  const run = (sql, values) => {
    if (fault.match && sql.includes(fault.match)) throw new Error(`injected D1 failure for ${fault.match}`);
    const statement = sqlite.prepare(sql);
    if (isQuery(sql)) {
      const results = statement.all(...values).map((row) => ({ ...row }));
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = statement.run(...values);
    return { success: true, results: [], meta: { changes: Number(info.changes) } };
  };

  class Prepared {
    constructor(sql, values = []) {
      this.sql = sql;
      this.values = values;
    }
    bind(...values) {
      return new Prepared(this.sql, values);
    }
    async first() {
      await tick();
      return run(this.sql, this.values).results[0] ?? null;
    }
    async all() {
      await tick();
      return run(this.sql, this.values);
    }
    async run() {
      await tick();
      return run(this.sql, this.values);
    }
  }

  const db = {
    prepare: (sql) => new Prepared(sql),
    async batch(statements) {
      await tick();
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((s) => run(s.sql, s.values));
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    // test helpers (not part of D1)
    rows: (sql, ...values) => sqlite.prepare(sql).all(...values).map((r) => ({ ...r })),
    exec: (sql) => sqlite.exec(sql),
    failStatementsContaining: (text) => {
      fault.match = text;
    },
    clearFailure: () => {
      fault.match = null;
    },
  };
  return db;
}

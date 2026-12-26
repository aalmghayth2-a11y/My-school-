/* اتصال قاعدة البيانات.
   على الإنترنت: Supabase (Postgres) عبر متغير البيئة DATABASE_URL.
   محلياً بلا DATABASE_URL: ملف SQLite صغير، للتجربة فقط. */
import { createClient } from '@libsql/client';
import pg from 'pg';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

const databaseUrl = String(process.env.DATABASE_URL || '').trim();
export const isPostgres = databaseUrl.length > 0;

/* Supabase يشترط اتصالاً آمناً. DATABASE_SSL=0 يوقفه للتجربة المحلية فقط. */
const pool = isPostgres
  ? new pg.Pool({
      connectionString: databaseUrl,
      ssl: process.env.DATABASE_SSL === '0' ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000
    })
  : null;

let sqlite = null;
if (!isPostgres) {
  mkdirSync(join(here, 'data'), { recursive: true });
  sqlite = createClient({ url: 'file:' + join(here, 'data', 'madrasati.db') });
}

/* كل الاستعلامات مكتوبة بعلامة ? كي تعمل مع القاعدتين.
   هنا نحوّلها إلى ‎$1, $2‎ إن كانت القاعدة Postgres. */
function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}

export async function all(sql, args = []) {
  if (isPostgres) {
    const res = await pool.query(toPgSql(sql), args);
    return res.rows;
  }
  const res = await sqlite.execute({ sql, args });
  return res.rows.map(r => ({ ...r }));
}

export async function one(sql, args = []) {
  const rows = await all(sql, args);
  return rows[0] || null;
}

export async function run(sql, args = []) {
  if (isPostgres) return pool.query(toPgSql(sql), args);
  return sqlite.execute({ sql, args });
}

export async function migrate() {
  const sql = readFileSync(join(here, 'schema.sql'), 'utf8');
  const statements = sql
    .split(';')
    .map(s => s.replace(/--[^\n]*/g, '').trim())
    .filter(Boolean);
  for (const statement of statements) {
    if (isPostgres) await pool.query(statement);
    else await sqlite.execute(statement);
  }
}

export async function closeDb() {
  if (isPostgres && pool) await pool.end();
}

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import pgvector from 'pgvector/pg';
import { BACKEND_DIR, settings } from './config.ts';
import { logger, sleep } from './util.ts';

const log = logger('tro-ly.db');
const SCHEMA = resolve(BACKEND_DIR, 'schema.sql');
const DB_WAIT_SEC = 180;

// bigint (count(*), id BIGSERIAL) trả về number như psycopg, không phải chuỗi.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));

export type Row = Record<string, any>;

export const pool = new pg.Pool({ connectionString: settings.databaseUrl, min: 1, max: 10 });
pool.on('error', (err) => log.error('Lỗi kết nối Postgres', err));

/** Chạy một câu SQL, trả mọi dòng. Tham số viết $1, $2… */
export async function query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query<T>(sql, params)).rows;
}

/** Dòng đầu tiên, không có thì null. */
export async function queryOne<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
  return (await pool.query<T>(sql, params)).rows[0] ?? null;
}

/** Số dòng bị sửa / xoá. */
export async function execute(sql: string, params: unknown[] = []): Promise<number> {
  return (await pool.query(sql, params)).rowCount ?? 0;
}

/** Vector cho tham số SQL: viết `$1::vector` trong câu SQL. */
export const toVector = (v: number[]) => pgvector.toSql(v);

/** UPDATE `table` SET các cột trong `cols` WHERE id = id. Tên bảng/cột do code đặt, không lấy từ người dùng. */
export async function updateById(table: string, id: string, cols: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(cols);
  const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  await pool.query(`UPDATE ${table} SET ${sets} WHERE id = $${keys.length + 1}`, [...Object.values(cols), id]);
}

let ready: Promise<void> | null = null;

/**
 * Tạo bảng (schema.sql, chạy lại không sao). Sau khi bật máy, Postgres (Docker Desktop) lên sau
 * backend/agent: chờ tối đa 3 phút thay vì lỗi luôn. Gọi nhiều lần chỉ chạy một lần.
 */
export function initDb(): Promise<void> {
  ready ??= (async () => {
    const deadline = Date.now() + DB_WAIT_SEC * 1000;
    const sql = readFileSync(SCHEMA, 'utf8');
    for (;;) {
      const client = new pg.Client({ connectionString: settings.databaseUrl });
      try {
        await client.connect();
        await client.query(sql);
        return;
      } catch (err) {
        const code = (err as { code?: string }).code;
        const connErr = code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === '57P03' || code === 'ECONNRESET';
        if (!connErr || Date.now() > deadline) throw err;
        log.warn(`Chưa kết nối được Postgres, thử lại sau 3s: ${(err as Error).message.split('\n')[0]}`);
        await sleep(3000);
      } finally {
        await client.end().catch(() => {});
      }
    }
  })();
  return ready;
}

export async function closeDb(): Promise<void> {
  await pool.end();
}

import { readFile } from 'node:fs/promises';
import pg from 'pg';

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) throw new Error('Missing DATABASE_URL env');

export const pool = new pg.Pool({
  connectionString: dbUrl,
  max: 10
});

export async function init() {
  const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}
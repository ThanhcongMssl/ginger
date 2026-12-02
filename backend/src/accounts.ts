/**
 * Tài khoản theo thiết bị.
 *
 * App tự sinh một mã thiết bị (UUID ngẫu nhiên, lưu Keychain dùng chung cho Ginger và Ginger
 * Dev; web lưu localStorage) và gửi kèm mọi request qua header `X-Device-Id`. Thiết bị lần đầu
 * gọi tới thì được tạo tài khoản mới. Mã thiết bị là UUID v4 (122 bit ngẫu nhiên) nên không
 * đoán được; ngoài ra vẫn phải có APP_TOKEN.
 *
 * Sau này đăng nhập Apple: gắn nhiều thiết bị vào cùng một `users.id` là dùng chung bộ nhớ.
 */

import { execute, pool, queryOne } from './db.ts';
import { parseUuid } from './util.ts';

/** Chỉ nhận UUID (dạng chuẩn, chữ thường); sai định dạng thì null. */
export const parseDeviceId = (raw: unknown): string | null => parseUuid(raw);

export async function userForDevice(deviceId: string): Promise<string> {
  const seen = await queryOne(
    'UPDATE devices SET last_seen_at = now() WHERE id = $1 RETURNING user_id', [deviceId],
  );
  if (seen) return seen.user_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = (await client.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0];
    const row = (await client.query(
      'INSERT INTO devices (id, user_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING user_id',
      [deviceId, user.id],
    )).rows[0];
    if (row) {
      await client.query('COMMIT');
      return row.user_id;
    }
    // Hai request đầu tiên của cùng thiết bị chạy song song: bên kia đã tạo trước.
    await client.query('ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const row = await queryOne('SELECT user_id FROM devices WHERE id = $1', [deviceId]);
  return row!.user_id;
}

/** Lọc giọng xung quanh (Krisp ở agent). Tốn phút voice isolation của LiveKit Cloud. */
export async function getVoiceIsolation(userId: string): Promise<boolean> {
  const row = await queryOne('SELECT voice_isolation FROM users WHERE id = $1', [userId]);
  return Boolean(row?.voice_isolation);
}

export async function setVoiceIsolation(userId: string, on: boolean): Promise<void> {
  await execute('UPDATE users SET voice_isolation = $1 WHERE id = $2', [on, userId]);
}

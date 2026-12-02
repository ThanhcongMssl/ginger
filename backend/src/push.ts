/**
 * Thông báo đẩy khi việc chạy nền (trình duyệt, sửa code, Coco) có kết quả.
 *
 * Mọi kết quả đều gửi qua Expo Push tới mọi máy của tài khoản, kể cả khi agent đã đọc lên: server không biết
 * chắc anh còn trong app (iOS treo app ngay khi ra nền, LiveKit còn thấy micro thêm tới ~20s; log 21/11 đọc
 * "đã push" vào phòng anh đã rời). App đang trò chuyện thì tự ẩn thông báo (src/push.ts), ra nền thì iOS hiện.
 * Chưa được đọc thì chạm vào thông báo → app mở, tự trò chuyện → agent đọc kết quả. Chạy trong backend (main.ts).
 */

import { execute, query } from './db.ts';
import { logger, sleep, spawn } from './util.ts';

const log = logger('tro-ly.push');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const RECEIPT_DELAYS_SEC = [15, 45, 120]; // Expo có biên nhận sau vài giây tới vài phút
const GRACE_SEC = 1;
const MAX_AGE = '10 minutes'; // backend khởi động lại thì không gửi bù kết quả cũ hơn
const POLL_SEC = 3;
const TABLES = ['browser_tasks', 'dev_tasks', 'local_tasks'];
const MAX_BODY = 300;

interface Ticket {
  status?: string;
  id?: string;
  details?: { error?: string };
}

export async function saveToken(userId: string, token: string): Promise<void> {
  await execute(
    'INSERT INTO push_tokens (token, user_id) VALUES ($1, $2) ' +
    'ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, updated_at = now()',
    [token, userId],
  );
}

/** Gửi tới mọi máy của tài khoản. Trả số máy gửi được; token hết hạn thì xoá. */
export async function send(userId: string, body: string): Promise<number> {
  const tokens = (await query('SELECT token FROM push_tokens WHERE user_id = $1', [userId])).map((r) => r.token as string);
  if (!tokens.length) return 0;
  if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY).replace(/\s+\S*$/, '') + '…';
  const msgs = tokens.map((to) => ({ to, title: 'Gừng', body, sound: 'default', data: { kind: 'task' } }));
  const r = await fetch(EXPO_PUSH_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msgs),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Expo push ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const tickets: Ticket[] = ((await r.json()) as { data?: Ticket[] }).data ?? [];
  const gone = tokens.filter((_, i) => tickets[i]?.details?.error === 'DeviceNotRegistered');
  if (gone.length) await execute('DELETE FROM push_tokens WHERE token = ANY($1)', [gone]);
  const errors = tickets.filter((k) => k.status !== 'ok');
  if (errors.length) log.warn(`Expo push lỗi: ${JSON.stringify(errors)}`);
  const ids = tickets.map((k) => k.id).filter((id): id is string => Boolean(id));
  if (ids.length) spawn(checkReceipts(ids), log);
  return tickets.length - errors.length;
}

/** Ticket ok chỉ là Expo đã nhận; biên nhận mới cho biết APNs có giao không (key APNs sai, máy gỡ app…). */
async function checkReceipts(ids: string[]): Promise<void> {
  const receipts: Record<string, { status?: string }> = {};
  try {
    for (const delay of RECEIPT_DELAYS_SEC) {
      await sleep(delay * 1000);
      const r = await fetch(EXPO_RECEIPTS_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids.filter((i) => !(i in receipts)) }),
        signal: AbortSignal.timeout(15_000),
      });
      Object.assign(receipts, ((await r.json()) as { data?: object }).data ?? {});
      if (Object.keys(receipts).length === ids.length) break;
    }
  } catch (err) {
    log.error('Không lấy được biên nhận Expo push', err);
  }
  const bad = Object.entries(receipts).filter(([, v]) => v.status !== 'ok');
  if (bad.length) log.warn(`APNs không nhận thông báo: ${JSON.stringify(Object.fromEntries(bad))}`);
  const got = Object.keys(receipts).length;
  if (got < ids.length) log.warn(`Expo chưa có biên nhận cho ${ids.length - got}/${ids.length} thông báo`);
  else if (!bad.length) log.info(`APNs đã nhận ${ids.length} thông báo`);
}

/** Vòng gửi thông báo, chạy suốt đời backend. */
export async function loop(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for (const table of TABLES) {
        // Đánh dấu trước khi gửi: lỗi mạng thì bỏ lượt này, không gửi lặp.
        const rows = await query(
          `UPDATE ${table} SET pushed_at = now() WHERE id IN (` +
          `SELECT id FROM ${table} WHERE result IS NOT NULL ` +
          "AND status IN ('done', 'waiting', 'failed') " +
          `AND finished_at < now() - interval '${GRACE_SEC} seconds' ` +
          `AND finished_at > now() - interval '${MAX_AGE}' ` +
          'AND (pushed_at IS NULL OR pushed_at < finished_at)) ' +
          'RETURNING id, user_id, result',
        );
        for (const row of rows) {
          const n = await send(row.user_id, row.result);
          log.info(`Thông báo đẩy ${table} ${row.id} tới ${n} máy`);
        }
      }
    } catch (err) {
      log.error('Lỗi gửi thông báo đẩy', err);
    }
    await sleep(POLL_SEC * 1000);
  }
}

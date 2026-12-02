/**
 * Model Claude để trò chuyện: người dùng chọn dòng (Haiku / Sonnet / Opus) trong Cài đặt,
 * không chọn phiên bản. Bản mới nhất của mỗi dòng lấy từ Models API (nhớ 1 giờ), cách tắt
 * thinking cũng theo khả năng model báo về vì mỗi bản một kiểu (Sonnet 5.5 chỉ nhận
 * `between_tools`, Haiku 5.5 nhận `disabled`, Opus 5.5 không tắt được).
 *
 * Lựa chọn lưu theo tài khoản ở DB (`users.chat_model`): agent chạy mỗi phiên trong một
 * process riêng.
 */

import { execute, queryOne } from './db.ts';
import { claude } from './llm.ts';
import { logger } from './util.ts';

const log = logger('tro-ly.chat_models');

export const FAMILIES = ['haiku', 'sonnet', 'opus'] as const;
export type Family = (typeof FAMILIES)[number];
export const DEFAULT_FAMILY: Family = 'sonnet';
const TTL_MS = 3600_000;
// Models API lỗi thì dùng các bản này; không gửi thinking (adaptive, bản nào cũng nhận).
const FALLBACK: Record<Family, string> = {
  haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5',
};

export interface ChatModel {
  family: Family;
  id: string;
  name: string;
  /** Tham số thêm cho messages.stream: thinking, output_config. */
  params: Record<string, unknown>;
}

let latest: Partial<Record<Family, ChatModel>> = {};
let fetchedAt = 0;

export const isFamily = (x: unknown): x is Family => FAMILIES.includes(x as Family);

/** Trả lời nói ngắn cần chữ đầu ra nhanh: tắt thinking nếu model cho tắt, effort thấp. */
function params(caps: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const types = caps?.thinking?.types ?? {};
  if (types.between_tools?.supported) out.thinking = { type: 'between_tools' };
  else if (types.disabled?.supported) out.thinking = { type: 'disabled' };
  if (caps?.effort?.low?.supported) out.output_config = { effort: 'low' };
  return out;
}

async function refresh(): Promise<void> {
  const newest: Partial<Record<Family, { id: string; display_name: string; created_at: string; capabilities: unknown }>> = {};
  for await (const m of claude.models.list()) {
    const family = FAMILIES.find((f) => m.id.startsWith(`claude-${f}-`));
    if (family && (!newest[family] || Date.parse(m.created_at) > Date.parse(newest[family]!.created_at))) {
      newest[family] = m;
    }
  }
  latest = {};
  for (const [f, m] of Object.entries(newest) as [Family, NonNullable<(typeof newest)[Family]>][]) {
    latest[f] = { family: f, id: m.id, name: m.display_name, params: params(m.capabilities) };
  }
  fetchedAt = Date.now();
  log.info(`Model mới nhất: ${JSON.stringify(Object.fromEntries(Object.entries(latest).map(([f, m]) => [f, m!.id])))}`);
}

export async function available(): Promise<Record<Family, ChatModel>> {
  if (Date.now() - fetchedAt > TTL_MS || !Object.keys(latest).length) {
    try {
      await refresh();
    } catch (err) {
      log.error('Không lấy được danh sách model, thử lại sau 1 phút', err);
      fetchedAt = Date.now() - TTL_MS + 60_000;
    }
  }
  const out = {} as Record<Family, ChatModel>;
  for (const f of FAMILIES) {
    out[f] = latest[f] ?? { family: f, id: FALLBACK[f], name: FALLBACK[f], params: { output_config: { effort: 'low' } } };
  }
  return out;
}

export async function getFamily(userId: string): Promise<Family> {
  const row = await queryOne('SELECT chat_model FROM users WHERE id = $1', [userId]);
  return isFamily(row?.chat_model) ? row!.chat_model : DEFAULT_FAMILY;
}

export async function setFamily(userId: string, family: Family): Promise<void> {
  await execute('UPDATE users SET chat_model = $1 WHERE id = $2', [family, userId]);
}

export async function current(userId: string): Promise<ChatModel> {
  const [models, family] = await Promise.all([available(), getFamily(userId)]);
  return models[family];
}

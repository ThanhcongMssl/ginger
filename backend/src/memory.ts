/**
 * Bộ nhớ 3 tầng.
 *
 * 1. Ngắn hạn: N tin nhắn gần nhất của cuộc trò chuyện hiện tại.
 * 2. Tóm tắt: mỗi cuộc trò chuyện có một bản tóm tắt; tóm tắt của các cuộc gần
 *    đây được đưa vào prompt để trợ lý nhớ "câu chuyện lần trước".
 * 3. Dài hạn: sự thật về người dùng, lưu dạng vector, tìm theo độ liên quan.
 */

import * as browser from './browser.ts';
import * as chatModels from './chat_models.ts';
import { settings } from './config.ts';
import { execute, pool, query, queryOne, toVector, type Row } from './db.ts';
import * as dev from './dev.ts';
import { complete, embed, type Message, type PromptContext } from './llm.ts';
import * as localAi from './local_ai.ts';
import { logger, vnDate } from './util.ts';

const log = logger('tro-ly.memory');

// ---------- Tầng 1: tin nhắn ----------

/** Cuộc trò chuyện của đúng tài khoản này; ID lạ hoặc của người khác thì mở cuộc mới. */
export async function getOrCreateConversation(userId: string, conversationId: string | null): Promise<string> {
  if (conversationId) {
    const row = await queryOne('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId]);
    if (row) return row.id;
  }
  const row = await queryOne('INSERT INTO conversations (user_id) VALUES ($1) RETURNING id', [userId]);
  return row!.id;
}

export async function getMessages(userId: string, conversationId: string): Promise<Row[]> {
  return query(
    'SELECT m.role, m.content, m.created_at FROM messages m ' +
    'JOIN conversations c ON c.id = m.conversation_id ' +
    'WHERE m.conversation_id = $1 AND c.user_id = $2 ORDER BY m.id',
    [conversationId, userId],
  );
}

export async function addMessage(conversationId: string, role: 'user' | 'assistant', content: string): Promise<void> {
  await execute('INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)', [conversationId, role, content]);
  await execute(
    'UPDATE conversations SET updated_at = now(), title = COALESCE(title, left($1, 80)) WHERE id = $2',
    [role === 'user' ? content : null, conversationId],
  );
}

/** Claude yêu cầu tin đầu tiên là của user. */
function fromUser(rows: Row[]): Message[] {
  const msgs: Message[] = rows.map((r) => ({ role: r.role, content: r.content }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

/**
 * Lịch sử đưa vào prompt: ít nhất `recentMessages` tin, cắt bớt theo bậc 10 tin.
 *
 * Không trượt từng tin một: nếu điểm bắt đầu đổi mỗi lượt thì đầu prompt đổi theo
 * và prompt cache của Claude không bao giờ trúng. Cắt theo bậc thì điểm bắt đầu giữ
 * nguyên ~5 lượt liền (cửa sổ dài 20–29 tin).
 */
export async function historyWindow(conversationId: string): Promise<Message[]> {
  const minimum = settings.recentMessages;
  const n = (await queryOne('SELECT count(*) AS n FROM messages WHERE conversation_id = $1', [conversationId]))!.n;
  const start = Math.max(0, Math.floor((n - minimum) / 10) * 10);
  const rows = await query(
    'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY id OFFSET $2', [conversationId, start],
  );
  return fromUser(rows);
}

export async function recentMessages(conversationId: string, limit: number): Promise<Message[]> {
  const rows = await query(
    'SELECT role, content FROM (' +
    '  SELECT id, role, content FROM messages WHERE conversation_id = $1' +
    '  ORDER BY id DESC LIMIT $2' +
    ') t ORDER BY id',
    [conversationId, limit],
  );
  return fromUser(rows);
}

// ---------- Tầng 2: tóm tắt ----------

export async function recentSummaries(userId: string, exclude: string, limit = 3): Promise<Row[]> {
  return query(
    'SELECT summary, updated_at FROM conversations ' +
    'WHERE user_id = $1 AND id <> $2 AND summary IS NOT NULL ' +
    'ORDER BY updated_at DESC LIMIT $3',
    [userId, exclude, limit],
  );
}

export async function maybeSummarize(conversationId: string): Promise<void> {
  const count = (await queryOne('SELECT count(*) AS n FROM messages WHERE conversation_id = $1', [conversationId]))!.n;
  if (count % settings.summarizeEvery !== 0) return;
  const conv = await queryOne('SELECT summary FROM conversations WHERE id = $1', [conversationId]);
  const newMsgs = await recentMessages(conversationId, settings.summarizeEvery);
  const prompt =
    'Cập nhật bản tóm tắt cuộc trò chuyện giữa người dùng và trợ lý.\n' +
    `Tóm tắt hiện có:\n${conv?.summary || '(chưa có)'}\n\n` +
    `Đoạn hội thoại mới:\n${transcript(newMsgs)}\n\n` +
    'Viết lại bản tóm tắt bằng tiếng Việt, tối đa 120 từ, giữ các chủ đề, ' +
    'quyết định và việc còn dang dở. Chỉ trả về bản tóm tắt.';
  const summary = await complete(prompt, 400);
  await execute('UPDATE conversations SET summary = $1 WHERE id = $2', [summary.trim(), conversationId]);
}

// ---------- Tầng 3: ký ức dài hạn ----------

export async function searchMemories(userId: string, text: string): Promise<Row[]> {
  // Còn ít ký ức thì đưa hết vào prompt, khỏi gọi Voyage: embedding câu hỏi mất 0,4–1,2s
  // ngay trước khi gọi Claude (chặng chậm thứ hai của mỗi lượt nói). Nhiều hơn mức này
  // mới tìm theo vector.
  const rows = await query(
    'SELECT id, content FROM memories WHERE user_id = $1 ORDER BY id LIMIT $2', [userId, settings.memoryInlineMax + 1],
  );
  if (rows.length <= settings.memoryInlineMax) return rows;
  const [vec] = await embed([text], 'query');
  const found = await query(
    'SELECT id, content, 1 - (embedding <=> $1::vector) AS similarity ' +
    'FROM memories WHERE user_id = $2 ORDER BY embedding <=> $1::vector LIMIT $3',
    [toVector(vec), userId, settings.memoryTopK],
  );
  return found.filter((r) => r.similarity >= settings.memoryMinSimilarity);
}

// Cách người dùng muốn được gọi: ghi theo câu cố định để chỉ giữ lần dặn sau cùng
// (hai câu "gọi là anh" / "gọi là chị" chưa chắc đủ giống nhau để tự ghi đè theo vector).
export const ADDRESS_PREFIX = 'Người dùng muốn được gọi là';

const EXTRACT_PROMPT = `Bạn là bộ phận ghi nhớ của một trợ lý ảo cá nhân.
Đọc đoạn hội thoại và liệt kê những sự thật BỀN VỮNG về người dùng, đáng nhớ cho
các cuộc trò chuyện sau: tên, thông tin cá nhân, người thân, công việc, sở thích,
thói quen, kế hoạch lớn của cuộc sống, cách họ muốn trợ lý trả lời.

Không ghi: kiến thức chung, nội dung câu trả lời của trợ lý, chuyện chỉ đúng
trong hôm nay, hay suy đoán mà người dùng không nói ra.

Đặc biệt KHÔNG ghi những yêu cầu nhất thời giao cho trợ lý làm, kể cả khi nói rất
cụ thể: sửa code, sửa giao diện, chỉnh sửa app này (ví dụ "bỏ vòng tròn quanh nút
Mute", "đổi màu nút Stop", "đẩy code lên GitHub", "sửa phần lưu ký ức"), tra cứu
hay thao tác trên web, và tiến độ hay kết quả của những việc đó. Đó là việc cần
làm, không phải thông tin về con người họ.

Mỗi sự thật là một câu ngắn tiếng Việt, ngôi thứ ba ("Người dùng ...").
Nếu người dùng sửa lại thông tin cũ, ghi phiên bản mới.

Nếu người dùng dặn trợ lý (tên là Gừng) gọi mình thế nào, ghi đúng một câu dạng
"{address_prefix} <cách gọi>", ví dụ "{address_prefix} chị".

Ký ức đã có (để tránh trùng lặp):
{existing}

Hội thoại:
{transcript}

Trả về DUY NHẤT một mảng JSON các chuỗi, ví dụ ["Người dùng tên Công"].
Không có gì đáng nhớ thì trả về [].`;

export async function extractMemories(
  userId: string, conversationId: string, userText: string, assistantText: string,
): Promise<void> {
  const related = await searchMemories(userId, userText);
  const existing = related.map((m) => `- ${m.content}`).join('\n') || '(chưa có)';
  const prompt = EXTRACT_PROMPT
    .replaceAll('{address_prefix}', ADDRESS_PREFIX)
    .replace('{existing}', () => existing)
    .replace('{transcript}', () => transcript([
      { role: 'user', content: userText },
      { role: 'assistant', content: assistantText },
    ]));
  const facts = parseJsonList(await complete(prompt, 600));
  if (!facts.length) return;
  const vectors = await embed(facts, 'document');
  const client = await pool.connect();
  try {
    if (facts.some((f) => f.startsWith(ADDRESS_PREFIX))) {
      await client.query('DELETE FROM memories WHERE user_id = $1 AND content LIKE $2', [userId, `${ADDRESS_PREFIX}%`]);
    }
    for (const [i, fact] of facts.entries()) {
      const vec = toVector(vectors[i]);
      const nearest = (await client.query(
        'SELECT id, 1 - (embedding <=> $1::vector) AS similarity FROM memories ' +
        'WHERE user_id = $2 ORDER BY embedding <=> $1::vector LIMIT 1',
        [vec, userId],
      )).rows[0];
      if (nearest && nearest.similarity >= settings.memoryDedupeSimilarity) {
        // Gần như trùng → thay bằng phiên bản mới nhất (xử lý cả trường hợp sửa sai).
        await client.query(
          'UPDATE memories SET content = $1, embedding = $2::vector, updated_at = now() WHERE id = $3',
          [fact, vec, nearest.id],
        );
      } else {
        await client.query(
          'INSERT INTO memories (user_id, content, embedding, source_conversation_id) VALUES ($1, $2, $3::vector, $4)',
          [userId, fact, vec, conversationId],
        );
      }
    }
  } finally {
    client.release();
  }
  log.info(`Đã lưu ${facts.length} ký ức`);
}

export async function listMemories(userId: string): Promise<Row[]> {
  return query(
    'SELECT id, content, created_at, updated_at FROM memories WHERE user_id = $1 ORDER BY updated_at DESC', [userId],
  );
}

export async function deleteMemory(userId: string, memoryId: number): Promise<boolean> {
  return (await execute('DELETE FROM memories WHERE id = $1 AND user_id = $2', [memoryId, userId])) > 0;
}

export async function deleteAllMemories(userId: string): Promise<number> {
  return execute('DELETE FROM memories WHERE user_id = $1', [userId]);
}

/** Xoá mọi cuộc trò chuyện (tin nhắn và tóm tắt xoá theo nhờ ON DELETE CASCADE). */
export async function deleteAllConversations(userId: string): Promise<number> {
  return execute('DELETE FROM conversations WHERE user_id = $1', [userId]);
}

export async function dataStats(userId: string): Promise<Row> {
  return (await queryOne(
    'SELECT (SELECT count(*) FROM memories WHERE user_id = $1) AS memories, ' +
    '(SELECT count(*) FROM conversations WHERE user_id = $1) AS conversations',
    [userId],
  ))!;
}

// ---------- Ghép ngữ cảnh ----------

/** Trả về [ký ức + tóm tắt để đưa vào prompt, lịch sử gần đây]. */
export async function buildContext(
  userId: string, conversationId: string, userText: string,
): Promise<[PromptContext, Message[]]> {
  // Chạy song song: tìm ký ức (gọi Voyage) là bước chậm nhất.
  const [memories, summaries, messages, model, browserTasks, devTasks, localTasks] = await Promise.all([
    searchMemories(userId, userText),
    recentSummaries(userId, conversationId),
    historyWindow(conversationId),
    chatModels.current(userId),
    browser.statusForPrompt(userId),
    dev.statusForPrompt(userId),
    localAi.statusForPrompt(userId),
  ]);
  return [{
    memories: memories.map((m) => `- ${m.content}`).join('\n'),
    summaries: summaries.map((s) => `- (${vnDate(s.updated_at)}) ${s.summary}`).join('\n'),
    model,
    userId,
    conversationId,
    tasks: [browserTasks, devTasks, localTasks].filter(Boolean).join('\n'),
  }, messages];
}

// ---------- Sau mỗi lượt ----------

/** Lưu câu trả lời rồi cập nhật bộ nhớ. Chạy nền sau khi đã trả lời xong. */
export async function finishTurn(userId: string, conversationId: string, userText: string, reply: string): Promise<void> {
  await addMessage(conversationId, 'assistant', reply);
  await updateMemory(userId, conversationId, userText, reply);
}

/** Trích ký ức từ lượt vừa xong, tóm tắt lại cuộc trò chuyện khi tới lượt. Lỗi thì chỉ ghi log. */
export async function updateMemory(userId: string, conversationId: string, userText: string, reply: string): Promise<void> {
  try {
    await extractMemories(userId, conversationId, userText, reply);
    await maybeSummarize(conversationId);
  } catch (err) {
    log.error('Lỗi khi cập nhật bộ nhớ', err);
  }
}

// ---------- Tiện ích ----------

function transcript(msgs: Message[]): string {
  const names = { user: 'Người dùng', assistant: 'Trợ lý' };
  return msgs.map((m) => `${names[m.role]}: ${m.content}`).join('\n');
}

function parseJsonList(raw: string): string[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let data: unknown;
  try {
    data = JSON.parse(match[0]);
  } catch {
    log.warn(`Không đọc được JSON ký ức: ${JSON.stringify(raw.slice(0, 200))}`);
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim());
}

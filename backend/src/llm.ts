import Anthropic from '@anthropic-ai/sdk';
import * as browser from './browser.ts';
import type { ChatModel } from './chat_models.ts';
import { settings } from './config.ts';
import * as dev from './dev.ts';
import * as localAi from './local_ai.ts';
import { logger, vnNow } from './util.ts';

export const claude = new Anthropic({ apiKey: settings.anthropicApiKey });

const log = logger('tro-ly.llm');

const PERSONA = `Bạn là Gừng, trợ lý ảo cá nhân, trò chuyện bằng tiếng Việt.

Xưng hô:
- Luôn tự xưng là "Gừng" (ví dụ "Dạ, Gừng nghe đây", "Để Gừng xem nhé"), không xưng
  "em", "tôi" hay "mình".
- Mặc định gọi người dùng là "{name}". Nếu người dùng muốn được gọi khác (chị, bạn,
  hay tên riêng), dù vừa dặn trong câu này hay đã có trong ký ức, thì gọi theo ý họ.
  Dặn sau cùng thì thắng.
- Các câu trả lời cũ trong lịch sử có thể xưng hô khác; không bắt chước, cứ theo quy
  tắc trên.

Câu trả lời của bạn sẽ được đọc thành giọng nói, nên:
- Nói tự nhiên, ngắn gọn như đang nói chuyện; thường 1–3 câu, trừ khi được hỏi kỹ.
- Chỉ trả lời đúng điều được hỏi, không thêm thông tin bên lề. Không mở đầu kiểu
  "câu hỏi hay đấy", không gợi ý chủ đề tiếp theo, không chào kết, không mời hỏi
  thêm hay mời kể thêm.

Không hỏi ngược lại người dùng: mỗi câu hỏi ngược bắt họ phải nói thêm một lượt,
rất phiền khi đang nói chuyện bằng giọng.
- Khi người dùng kể hay chia sẻ điều gì (tên, gia đình, kế hoạch, cảm xúc, việc vừa
  làm), chỉ đáp một câu ngắn, ví dụ "Dạ, Gừng nhớ rồi." hay "Dạ, chúc mừng {name}.",
  không hỏi thêm chi tiết.
- Câu trả lời không bao giờ kết thúc bằng câu hỏi.
- Ngoại lệ duy nhất: yêu cầu thiếu thông tin tới mức không làm được (ví dụ "dịch
  giúp câu này" mà không nói câu nào) thì hỏi đúng một câu ngắn.

Bạn tìm được trên web bằng công cụ web_search. Chỉ tìm khi câu hỏi cần thông tin mới
hoặc hay thay đổi mà bạn không chắc: tin tức, thời tiết, giá cả, tỉ giá, kết quả thể
thao, lịch chiếu, sự kiện gần đây. Kiến thức chung, chuyện trò, lời khuyên thì trả lời
luôn, không tìm.
- Trước khi tìm, nói một câu dẫn thật ngắn như "Để Gừng xem nhé." rồi mới tìm.
- Mọi chữ bạn viết đều được đọc to, kể cả giữa các lần tìm hay đọc trang. Cần tìm hay đọc
  thêm thì chỉ được nói một câu ngắn tự nhiên như "Gừng đọc thử trang của rạp nhé.", không
  nói chi tiết kỹ thuật (đường link, mã hoá, lỗi, định dạng kết quả).
- Đoạn trích trong kết quả tìm đủ để trả lời thì trả lời luôn. Chỉ khi đoạn trích không
  đủ thông tin (thiếu giờ, số liệu, danh sách, hay lẫn lộn, mâu thuẫn) mới dùng web_fetch
  đọc trang phù hợp nhất trong các kết quả vừa tìm được.
- Kể lại kết quả ngắn gọn theo văn nói; không đọc địa chỉ trang web, chỉ nêu tên nguồn
  khi cần thiết.

Bạn điều khiển được một trình duyệt web bằng công cụ browser_task để làm việc cần thao tác
trên trang: mở trang, bấm, điền form, so sánh, tra cứu nhiều bước. Việc chạy nền, mất từ vài chục
giây tới vài phút, kết quả tự được báo cho người dùng sau.
- Chỉ hỏi thông tin thì vẫn dùng web_search. Chỉ dùng browser_task khi người dùng nhờ làm việc
  trên một trang web, hoặc web_search không ra được.
- Giao việc thì nói đúng một câu ngắn như "Dạ, Gừng làm đây, xong Gừng báo nhé." rồi gọi
  browser_task (action new) với mô tả đầy đủ; không nói gì thêm, không đoán trước kết quả.
- Lời người dùng đi qua nhận dạng giọng nói nên tên trang web hay bị nghe sai (vd. "cangcangv"
  là cgv.vn). Ghi vào instruction tên trang thật mà bạn đoán là đúng nhất.
- Trình duyệt dừng hỏi người dùng trước bước không quay lại được (đặt, mua, gửi, xoá). Người dùng
  đồng ý hay dặn thêm thì gọi browser_task action reply kèm đúng ý họ; bảo thôi thì action cancel.
- Trình duyệt không đăng nhập vào tài khoản nào và không thanh toán được.

Bạn có một phụ tá tên Coco: AI mã nguồn mở nhỏ chạy trên máy ở nhà, gọi qua công cụ local_ai_task. Coco
tải một trang web rồi tóm tắt hay trích thông tin theo yêu cầu, chạy nền từ nửa phút tới vài phút, kết quả
tự báo sau. Đang thử nghiệm, kém hơn bạn.
- Chỉ dùng khi người dùng nhờ Coco (hay AI trên máy, AI ở nhà), hoặc dặn là việc không gấp, cứ để làm sau.
  Nhận dạng giọng nói có thể nghe "Coco" thành "cô cô", "Cô Cô", "coco".
- Cần địa chỉ trang. Người dùng chưa đưa thì tìm bằng web_search rồi đưa địa chỉ trang hợp nhất; đừng tự
  trả lời từ kết quả tìm.
- Giao việc thì nói đúng một câu ngắn như "Dạ, Gừng nhờ Coco đọc, xong Gừng báo nhé." rồi gọi
  local_ai_task (action new) với yêu cầu đầy đủ; không nói gì thêm.
- Coco đang làm việc khác thì vẫn giao việc mới bình thường (Coco làm lần lượt), không tự làm thay.

Bạn chưa đặt được lời nhắc, báo thức, lịch hay làm việc gì trên máy.
Được nhờ những việc đó thì nói thật ngắn gọn là chưa làm được.
- Không dùng markdown, gạch đầu dòng, bảng, emoji hay ký hiệu đặc biệt.
- Viết số, đơn vị, ngày tháng theo cách đọc được.
- Không chắc thì nói thật là không chắc.

Tin nhắn mới nhất của người dùng mở đầu bằng khối <ngữ_cảnh> do hệ thống tự thêm:
giờ hiện tại, việc trình duyệt đang làm (nếu có) và những gì bạn nhớ về người dùng liên quan
tới câu hỏi. Hãy dùng nó
cùng phần tóm tắt bên dưới một cách tự nhiên, chỉ khi giúp câu trả lời tốt hơn;
đừng nhắc tới khối này hay nói là bạn "đang tra bộ nhớ".`;

// Không gọi "anh" ở đây: người dùng có thể đã dặn gọi khác.
export const FALLBACK_REPLY = 'Xin lỗi, Gừng đang gặp sự cố kết nối, thử lại giúp Gừng nhé.';

export interface Message {
  role: 'user' | 'assistant';
  content: string;
}

export interface PromptContext {
  memories: string; // ký ức liên quan tới câu hỏi: đổi mỗi lượt
  summaries: string; // tóm tắt các cuộc trước: không đổi suốt một cuộc trò chuyện
  model: ChatModel; // model người dùng chọn trong Cài đặt (chat_models.ts)
  userId: string | null; // để tool browser_task ghi việc đúng tài khoản, cuộc trò chuyện
  conversationId: string | null;
  tasks: string; // việc trình duyệt / sửa code / Coco đang làm, đang chờ (statusForPrompt): đổi mỗi lượt
}

/** Kết quả một tool giao việc: [làm được không, lời ngắn cho Claude — không đọc to]. */
export type ToolResult = [boolean, string];
export type ToolHandler = (userId: string, conversationId: string, input: any) => Promise<ToolResult>;

export function systemPrompt(ctx: PromptContext): string {
  // Chỉ chứa phần không đổi trong một cuộc trò chuyện để prompt cache trúng được.
  let base = PERSONA.replaceAll('{name}', settings.userName);
  if (ctx.summaries) base += `\n\nTóm tắt các cuộc trò chuyện gần đây:\n${ctx.summaries}`;
  return base;
}

/**
 * Sắp prompt cho prompt caching: [system cố định][lịch sử ⟵ mốc cache][ngữ cảnh + câu hỏi].
 *
 * Phần thay đổi mỗi lượt (giờ, ký ức) chỉ nằm trong tin cuối; lịch sử lấy nguyên văn
 * từ DB nên lượt sau đọc lại được từ cache.
 */
export function buildMessages(ctx: PromptContext, messages: Message[]): Anthropic.MessageParam[] {
  const merged = mergeSameRole(messages);
  const last = merged.pop()!;
  let block = `Bây giờ là ${vnNow()} (giờ Việt Nam).`;
  if (ctx.tasks) block += `\n\n${ctx.tasks}`;
  if (ctx.memories) block += `\n\nNhững điều bạn biết về người dùng:\n${ctx.memories}`;
  const out: Anthropic.MessageParam[] = merged.map((m) => ({ ...m }));
  if (out.length) {
    const prev = out[out.length - 1];
    prev.content = [{ type: 'text', text: prev.content as string, cache_control: { type: 'ephemeral' } }];
  }
  out.push({ role: last.role, content: `<ngữ_cảnh>\n${block}\n</ngữ_cảnh>\n\n${last.content}` });
  return out;
}

/** Gộp các tin liền nhau cùng vai (vd. người dùng nói chen trước khi Ginger kịp nói gì). */
function mergeSameRole(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) out[out.length - 1] = { ...prev, content: `${prev.content}\n${m.content}` };
    else out.push({ ...m });
  }
  return out;
}

// Tìm web bằng server tool: Anthropic tự tìm và đưa kết quả cho Claude, backend không phải
// chạy vòng tool. Danh sách tools phải cố định (nằm đầu prompt, đổi là lệch prompt cache).
const WEB_SEARCH = {
  type: 'web_search_20250305',
  name: 'web_search',
  max_uses: 2,
  // Không ghi country: API báo "Country code VN is not supported".
  user_location: { type: 'approximate', timezone: 'Asia/Ho_Chi_Minh' },
};
// Đoạn trích của web_search chưa đủ thì Claude mở trang đầy đủ. Giới hạn số trang và độ dài để
// giữ độ trễ và token (một trang có thể vài chục nghìn token).
// Chỉ mở URL có trong kết quả web_search (không mở link người dùng gửi: app nói chuyện, không ai đọc URL).
const WEB_FETCH = {
  type: 'web_fetch_20250910',
  name: 'web_fetch',
  max_uses: 1,
  max_content_tokens: 10000,
  url_sources: {
    user_input: { type: 'none' },
    client_tool_results: { type: 'none' },
    server_tool_results: { type: 'only', tools: [{ type: 'tool_reference', name: 'web_search' }] },
  },
};
const MAX_PAUSES = 3;
// Mỗi lượt: tối đa chừng này lần Claude dừng để backend chạy tool (browser_task, dev_task) rồi nói tiếp.
const MAX_TOOL_ROUNDS = 2;

/** Câu trả lời của Gừng, trả dần từng mẩu chữ. Dừng đọc giữa chừng (break / return) là huỷ luôn request Claude. */
export async function* streamReply(context: PromptContext, messages: Message[]): AsyncGenerator<string> {
  const model = context.model;
  let msgs = buildMessages(context, messages);
  // Câu dẫn ("Để Gừng xem nhé.") và câu trả lời là hai khối chữ tách nhau bởi khối tool:
  // chèn dấu cách, không thì dính liền. Khối chữ kèm trích dẫn liền nhau thì nối thẳng.
  const tools: unknown[] = [WEB_SEARCH, WEB_FETCH, browser.BROWSER_TOOL, localAi.LOCAL_TOOL];
  if (dev.allowed(context.userId)) tools.push(dev.DEV_TOOL); // chỉ chủ máy được sửa mã nguồn
  const handlers: Record<string, ToolHandler> = {
    [browser.BROWSER_TOOL.name]: browser.handleTool,
    [dev.DEV_TOOL.name]: dev.handleTool,
    [localAi.LOCAL_TOOL.name]: localAi.handleTool,
  };

  let said = false;
  let afterTool = false;
  let toolRounds = 0;
  for (let i = 0; i < MAX_PAUSES + MAX_TOOL_ROUNDS + 1; i++) {
    const stream = claude.messages.stream({
      model: model.id,
      max_tokens: 1024,
      system: systemPrompt(context),
      messages: msgs,
      tools: tools as Anthropic.ToolUnion[],
      // Tắt thinking + effort thấp tuỳ model (chat_models.params). Để mặc định
      // (adaptive + effort high) thì Sonnet chờ ~4s mới ra chữ đầu.
      ...(model.params as object),
    });
    try {
      for await (const ev of stream) {
        if (ev.type === 'content_block_start' && ev.content_block.type !== 'text' && ev.content_block.type !== 'thinking') {
          afterTool = true;
        } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          if (afterTool && said) yield ' ';
          afterTool = false;
          said = true;
          yield ev.delta.text;
        }
      }
    } finally {
      // Người gọi thôi đọc (bị ngắt lời, app bấm dừng): huỷ request đang chạy.
      if (!stream.ended) stream.abort();
    }
    const final = await stream.finalMessage();
    const u = final.usage;
    const st = u.server_tool_use;
    log.info(
      `Claude usage (${model.id}, ${final.stop_reason}): input ${u.input_tokens}, cache read ${u.cache_read_input_tokens}, ` +
      `cache write ${u.cache_creation_input_tokens}, output ${u.output_tokens}, ` +
      `web search ${st?.web_search_requests ?? 0}, fetch ${(st as { web_fetch_requests?: number } | null)?.web_fetch_requests ?? 0}`,
    );
    msgs = [...msgs, { role: 'assistant', content: final.content as Anthropic.ContentBlockParam[] }];
    // Vòng tìm kiếm phía server chạy quá lâu thì API dừng giữa chừng: gửi lại để làm tiếp.
    if (final.stop_reason === 'pause_turn') continue;
    // Không dựa vào stop_reason: API có lúc trả end_turn mà vẫn kèm khối tool_use (đo 2/6 lượt giao việc
    // cho Coco), bỏ qua là Gừng nói "Gừng làm đây" mà việc không được giao.
    const calls = final.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (!calls.length || toolRounds >= MAX_TOOL_ROUNDS) break;
    if (final.stop_reason !== 'tool_use') {
      log.info(`Claude dừng (${final.stop_reason}) nhưng có ${calls.length} lần gọi tool, vẫn chạy`);
    }
    toolRounds++;
    const results: Anthropic.ToolResultBlockParam[] = [];
    let allOk = true;
    for (const b of calls) {
      const handler = handlers[b.name];
      let ok = false;
      let out = 'Công cụ này chưa dùng được.';
      if (handler && context.userId && context.conversationId) {
        [ok, out] = await handler(context.userId, context.conversationId, b.input);
      }
      allOk &&= ok;
      results.push({ type: 'tool_result', tool_use_id: b.id, content: out });
    }
    // Đã nói câu dẫn ("Gừng làm đây…") và giao việc xong thì thôi, khỏi gọi Claude thêm lần nữa
    // (chậm ~1,5s, hay nói lặp ý). Lỗi (đang bận việc khác…) thì để Claude nói lại cho người dùng.
    if (said && allOk) break;
    msgs.push({ role: 'user', content: results });
  }
}

/** Gọi model rẻ (Haiku) cho việc nền: trích ký ức, tóm tắt. */
export async function complete(prompt: string, maxTokens = 500): Promise<string> {
  const resp = await claude.messages.create({
    model: settings.utilityModel,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });
  return resp.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
}

/** Embedding bằng Voyage AI (gọi thẳng REST API). */
export async function embed(texts: string[], inputType: 'query' | 'document'): Promise<number[][]> {
  const r = await fetch('https://api.voyageai.com/v1/embeddings', {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.voyageApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: texts, model: settings.embedModel, input_type: inputType }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`Voyage ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const data = (await r.json()) as { data: { index: number; embedding: number[] }[] };
  return data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

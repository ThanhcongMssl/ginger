/**
 * Agent giọng nói trên LiveKit: rảnh tay, ngắt lời được bằng giọng.
 *
 * LiveKit (WebRTC) lo vận chuyển audio, và khử tiếng vọng + khử ồn ngay trên điện thoại,
 * nên micro mở suốt cả lúc Ginger nói. Agent này:
 * - nghe bằng Soniox STT, chốt lượt theo endpoint của Soniox (LiveKit chưa có mô hình
 *   turn detection cho tiếng Việt);
 * - trả lời bằng Claude + bộ nhớ 3 tầng (tự viết `llmNode`, giữ nguyên prompt caching);
 * - đọc bằng Soniox TTS (stream qua WebSocket);
 * - khi người dùng nói chen vào: dừng đọc (VAD Silero phát hiện tiếng nói) và chỉ lưu phần
 *   câu trả lời đã kịp đọc.
 *
 * Chạy (cần LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET trong .env):
 *     node src/agent.ts download-files   # lần đầu: tải model
 *     node src/agent.ts dev
 *
 * Bản Node của LiveKit Agents tính thời gian bằng mili giây (bản Python tính bằng giây).
 */

import { fileURLToPath } from 'node:url';
import { ReadableStream } from 'node:stream/web';
import {
  type JobContext, type JobProcess, ServerOptions, cli, defineAgent, llm, stt, voice,
} from '@livekit/agents';
import * as krisp from '@livekit/agents-plugin-krisp';
import * as silero from '@livekit/agents-plugin-silero';
import * as soniox from '@livekit/agents-plugin-soniox';
import { type AudioFrame, type RpcInvocationData, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import * as accounts from './accounts.ts';
import * as browser from './browser.ts';
import * as chatModels from './chat_models.ts';
import { settings } from './config.ts';
import { initDb, type Row } from './db.ts';
import * as dev from './dev.ts';
import { FALLBACK_REPLY, streamReply } from './llm.ts';
import * as localAi from './local_ai.ts';
import * as memory from './memory.ts';
import { logger, sleep, spawn } from './util.ts';
import { STT_CONTEXT } from './voice.ts';

const log = logger('tro-ly.agent');

// Đổi tên bằng biến AGENT_NAME khi chạy thử song song với agent thật (backend gọi agent tên 'ginger').
const AGENT_NAME = process.env.AGENT_NAME || 'ginger';
// Im lặng lâu như vậy thì kết thúc cuộc gọi (STT tính tiền theo phút audio).
const AWAY_TIMEOUT_SEC = 20;
// Báo sẵn sàng dù chưa thấy âm thanh từ micro sau chừng này giây kể từ khi phiên bắt đầu.
const MIC_READY_FALLBACK_SEC = 6;
// Hỏi DB xem trình duyệt / phần sửa code / Coco đã làm xong việc nào để đọc kết quả.
const ANNOUNCE_POLL_SEC = 2;
// Việc được giao đang chạy thì im lặng cũng chưa kết thúc phiên (để đọc kết quả), tối đa chừng này.
const BROWSER_WAIT_MAX_SEC = 420;
// Sửa code lâu hơn (Claude Code tối đa 20 phút + áp dụng). Giữ phiên chỉ tốn phút STT lúc im (rẻ).
const DEV_WAIT_MAX_SEC = 1500;
// Coco, AI trên máy (local_ai.ts), tối đa 10 phút một việc.
const LOCAL_WAIT_MAX_SEC = 660;
const CONFIRM_HEARD_SEC = 6; // đọc xong kết quả mà anh còn trong phòng chừng này mới tính là đã nghe

// Lọc tiếng vọng: khử vọng trên điện thoại không triệt hết, STT vẫn nghe ra lời Ginger
// (vd. Ginger nói "bé Dừa ngửi mùi quen" → STT nghe "Bé giờ ngửi mùi quê") rồi tự ngắt
// lời mình. Đoạn nói bắt đầu lúc Ginger đang nói (hoặc chưa quá ECHO_START_TAIL_SEC sau
// khi thôi nói) mà phần lớn âm tiết trùng với câu Ginger vừa nói thì bỏ.
const ECHO_START_TAIL_SEC = 1.0;
// Giữ câu đã nói làm mẫu so thêm chừng này sau khi thôi nói (STT chốt câu trễ ~0,5–2s).
const ECHO_KEEP_SEC = 3.0;
const ECHO_MATCH = 0.6;
// Lời ngắt quen thuộc (đã bỏ dấu), đủ để dừng Ginger dù chỉ 1–2 âm tiết.
const STOP_WORDS = new Set(['thoi', 'dung', 'ngung', 'khoan', 'stop', 'im', 'lai']);
// Câu còn dở: Soniox chốt lượt sau ~0,5s im lặng, anh ngập ngừng ("Thì…", "à…", "trong game…")
// là Gừng trả lời luôn rồi bị ngắt, câu hỏi vỡ thành nhiều tin. Câu chốt mà trông còn dở thì
// chờ thêm: hễ nói tiếp trong lúc chờ là LiveKit huỷ lượt chốt, gộp vào cùng một câu.
// Tính từ lúc ngừng nói; endpoint của Soniox tới sau ~0,8s nên thực tế chờ thêm ~1,2s (1,5s thì
// chỉ còn ~0,7s: nói tiếp sau 0,7s vẫn bị chốt, đo bằng client giả).
const INCOMPLETE_COMMIT_DELAY_MS = 2000;
// Câu dừng ở mấy chữ này thì gần như chắc còn tiếp. So nguyên dấu ("sau" ≠ "sáu", "ở" ≠ "ô").
const TRAILING_WORDS = new Set([
  'là', 'thì', 'mà', 'của', 'và', 'với', 'nhưng', 'hoặc', 'để', 'cho', 'khi', 'nếu', 'vì',
  'tại', 'trong', 'ngoài', 'ở', 'về', 'từ', 'đến', 'tới', 'những', 'các', 'một', 'cái',
  'kiểu', 'như', 'bằng', 'theo', 'sau', 'trước', 'giữa', 'trên', 'dưới', 'rằng', 'xem',
  'à', 'ờ', 'ơ', 'ừm', 'um', 'uh', 'ah',
]);
// Câu 1–2 chữ vẫn trọn vẹn: trả lời, đồng ý, ngắt lời, cảm thán.
const SHORT_COMPLETE = new Set([
  'có', 'không', 'ừ', 'ừ ừ', 'vâng', 'dạ', 'ok', 'oke', 'okay', 'ok em', 'đúng', 'đúng rồi',
  'phải', 'không phải', 'rồi', 'được', 'được rồi', 'thôi', 'dừng', 'dừng lại', 'ngừng', 'khoan',
  'stop', 'cảm ơn', 'cảm ơn em', 'chào', 'chào em', 'hay', 'hay quá', 'tốt', 'sai', 'chưa',
  'biết rồi', 'xong', 'xong rồi', 'tiếp', 'tiếp đi', 'đi', 'hả', 'gì', 'sao', 'sao thế',
  'thế à', 'vậy à', 'thật à', 'ồ', 'wow', 'tạm biệt', 'bye',
  // đuôi câu hỏi hay bị Soniox tách thành mẩu riêng ("Giá vàng hôm nay. Bao nhiêu?")
  'bao nhiêu', 'là gì', 'thế nào', 'ra sao', 'ở đâu', 'khi nào', 'lúc nào', 'tại sao', 'vì sao',
  'được không', 'phải không', 'đúng không', 'không em', 'nhé', 'nha', 'nhé em',
]);
const FILLERS = new Set(['à', 'ờ', 'ơ', 'ừm', 'um', 'uh', 'ah', 'thì', 'là', 'mà']);
const TRANSCRIPTS = new Set([
  stt.SpeechEventType.INTERIM_TRANSCRIPT,
  stt.SpeechEventType.PREFLIGHT_TRANSCRIPT,
  stt.SpeechEventType.FINAL_TRANSCRIPT,
]);

// Ginger đọc số thành chữ ("một nghìn chín trăm bốn mươi lăm") nhưng STT nghe lại ra chữ số
// ("1945", có khi vỡ thành "19.", "45."): coi mọi số là "#", khớp với bất kỳ chữ số đếm nào.
const NUMBER_WORDS = new Set([
  'khong', 'mot', 'hai', 'ba', 'bon', 'tu', 'nam', 'lam', 'sau', 'bay', 'tam', 'chin',
  'muoi', 'tram', 'nghin', 'ngan', 'trieu', 'ty', 'linh', 'le', 'ruoi', 'phay',
]);

const WORD_RE = /[\p{L}\p{N}_]+/gu; // như \w của Python (có chữ có dấu)
const words = (s: string) => s.normalize('NFC').toLowerCase().match(WORD_RE) ?? [];

/** Âm tiết bỏ dấu: tiếng vọng hay bị nghe sai dấu ("nhầm" → "nằm", "quen" → "quê"). */
function syllables(text: string): string[] {
  const t = text.toLowerCase().replaceAll('đ', 'd').normalize('NFD').replace(/\p{M}/gu, '');
  return (t.match(/[a-z0-9]+/g) ?? []).map((w) => (/^\d/.test(w) ? '#' : w));
}

function same(a: string, b: string): boolean {
  if (a === '#' || b === '#') return (a === '#' || NUMBER_WORDS.has(a)) && (b === '#' || NUMBER_WORDS.has(b));
  // Gần đúng: thiếu/thừa một chữ cuối ("que" ≈ "quen"), chỉ với âm tiết dài.
  return a === b || (Math.min(a.length, b.length) >= 3 && Math.abs(a.length - b.length) === 1 && (a.startsWith(b) || b.startsWith(a)));
}

/**
 * Số âm tiết của a trùng với b theo đúng thứ tự (LCS). Tiếng vọng giữ thứ tự lời
 * Ginger; câu người dùng nói chỉ tình cờ dùng lại vài chữ thông dụng, lộn thứ tự.
 */
function commonInOrder(a: string[], b: string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const cur = [0];
    b.forEach((y, j) => cur.push(same(x, y) ? prev[j] + 1 : Math.max(prev[j + 1], cur[j])));
    prev = cur;
  }
  return prev[prev.length - 1];
}

/** Đoạn người dùng vừa nói (một lần STT chốt) có vẻ còn dở, nên chờ thêm rồi mới trả lời. */
export function looksIncomplete(text: string): boolean {
  const stripped = text.trim();
  const ws = words(stripped);
  if (!ws.length) return false;
  if (stripped.endsWith(',') || stripped.endsWith('…') || stripped.endsWith('...')) return true;
  if (ws.every((w) => FILLERS.has(w))) return true;
  if (TRAILING_WORDS.has(ws[ws.length - 1])) return true;
  // Soniox ghi chỗ ngập ngừng thành "…"/dấu chấm ngay trong đoạn ("Thủ đô của... Nước."):
  // xét mẩu sau cùng, mẩu 1–2 chữ lạ thì còn dở.
  const pieces = stripped.toLowerCase().split(/\.\.\.|…|[.?!]/).filter((p) => /[\p{L}\p{N}_]/u.test(p));
  const last = pieces.length ? words(pieces[pieces.length - 1]) : ws;
  return last.length <= 2 && !SHORT_COMPLETE.has(last.join(' '));
}

export function isEcho(heard: string, said: string): boolean {
  const ws = syllables(heard);
  const ref = syllables(said);
  if (!ws.length || !ref.length) return false;
  if (ws.length < 3) {
    // 1–2 âm tiết chưa đủ để phân biệt, trừ lời ngắt quen thuộc ("thôi", "dừng lại")
    // mà Ginger không vừa nói: cho qua ngay để Ginger dừng nhanh.
    if (ws.every((w) => STOP_WORDS.has(w)) && !ws.some((w) => ref.includes(w))) return false;
    // Một âm tiết (tạm hay chốt): chưa phân biệt được, tiếng vọng hay bị nghe sai hẳn
    // ("dời" → "Rơi", "Thăng" → "Tham"), nên chờ thêm.
    if (ws.length === 1) return true;
    // Hai âm tiết (cả bản tạm, để ngắt lời ngay từ chữ thứ hai thay vì chờ chữ thứ ba):
    // vọng nếu từng âm tiết là chữ Ginger vừa nói, hoặc phần đầu của chữ đó
    // (STT hay cắt cụt tiếng vọng: "Vùng" → "Vù").
    return ws.every((w) => ref.some((r) => same(w, r) || r.startsWith(w)));
  }
  return commonInOrder(ws, ref) / ws.length >= ECHO_MATCH;
}

/**
 * AgentSession bắt buộc có LLM mới chịu trả lời, nhưng `Ginger.llmNode` tự gọi
 * Claude nên LLM này không bao giờ được dùng.
 */
class NoLLM extends llm.LLM {
  label(): string {
    return 'none';
  }

  chat(): llm.LLMStream {
    throw new Error('Không dùng: Ginger.llmNode tự gọi Claude');
  }
}

const now = () => performance.now() / 1000; // giây, đơn điệu

class Ginger extends voice.Agent {
  userId: string;
  conversationId: string;
  lastUserText = '';
  // Những gì Ginger đã/đang nói gần đây, để nhận ra tiếng vọng (xem isEcho).
  private said = '';
  private speaking = false;
  private spokeUntil = 0;
  private segmentMayEcho = false;
  // Đoạn STT vừa chốt, từ lần endpoint trước tới giờ (xem looksIncomplete).
  private segmentText = '';
  // Gọi một lần khi âm thanh thật từ micro bắt đầu tới (xem watchMic).
  onMicReady: () => void = () => {};
  micReady = false;
  // Lượt trả lời gần nhất và việc ghi nó vào DB (xem onUserTurnCompleted).
  lastSpeech: voice.SpeechHandle | null = null;
  savingReply: Promise<void> = Promise.resolve();

  constructor(userId: string, conversationId: string) {
    // Persona nằm trong llm.systemPrompt, không dùng instructions của LiveKit.
    super({ instructions: '' });
    this.userId = userId;
    this.conversationId = conversationId;
  }

  /**
   * Báo khi âm thanh thật từ micro đầu tiên tới agent.
   *
   * Agent chuyển sang "đang nghe" ngay khi vào phòng, nhưng kết nối nhận audio của anh còn
   * mất thêm 1,3–2,6s; trong lúc đó LiveKit chỉ đưa khung toàn số 0, nói gì cũng mất. Micro
   * thật (kể cả lúc im) luôn có chút tiếng nền nên khung khác 0 đầu tiên = đã nhận được audio.
   */
  private async *watchMic(frames: AsyncIterable<AudioFrame>): AsyncGenerator<AudioFrame> {
    const t0 = now();
    for await (const f of frames) {
      if (!this.micReady && f.data.some((x) => x !== 0)) {
        this.micReady = true;
        log.info(`Micro đã tới agent sau ${(now() - t0).toFixed(2)}s`);
        this.onMicReady();
      }
      yield f;
    }
  }

  onAgentState(state: string): void {
    if (state === 'speaking') {
      this.speaking = true;
    } else if (this.speaking) {
      this.speaking = false;
      this.spokeUntil = now();
    }
  }

  /** Ghi lại câu Ginger nói ngoài llmNode (kết quả việc nền) để lọc tiếng vọng. */
  noteSaid(text: string): void {
    this.said = this.sinceSpoke() <= ECHO_KEEP_SEC ? `${this.said} ${text}` : text;
  }

  private sinceSpoke(): number {
    return this.speaking ? 0 : now() - this.spokeUntil;
  }

  override async sttNode(
    audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>, modelSettings: voice.ModelSettings,
  ): Promise<ReadableStream<stt.SpeechEvent | string> | null> {
    const upstream = await voice.Agent.default.sttNode(this, this.watchMic(audio), modelSettings);
    if (!upstream) return null;
    const self = this;
    async function* filtered(): AsyncGenerator<stt.SpeechEvent | string> {
      for await (const ev of upstream!) {
        if (typeof ev === 'string') {
          yield ev;
          continue;
        }
        const text = ev.alternatives?.[0]?.text;
        if (ev.type === stt.SpeechEventType.START_OF_SPEECH) {
          self.segmentMayEcho = self.sinceSpoke() <= ECHO_START_TAIL_SEC;
        } else if (TRANSCRIPTS.has(ev.type) && self.segmentMayEcho && text !== undefined) {
          if (isEcho(text, self.said)) {
            if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT) log.info(`Bỏ tiếng vọng: ${JSON.stringify(text)}`);
            continue;
          }
        }
        if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT && text !== undefined) {
          self.segmentText = `${self.segmentText} ${text}`.trim();
        } else if (ev.type === stt.SpeechEventType.END_OF_SPEECH) {
          // Đặt trước khi LiveKit nhận END_OF_SPEECH: nó đọc minDelay lúc bắt đầu chờ chốt.
          const wait = looksIncomplete(self.segmentText);
          if (wait) log.info(`Câu còn dở, chờ thêm: ${JSON.stringify(self.segmentText)}`);
          self.segmentText = '';
          self.session.updateOptions({
            turnHandling: { endpointing: { minDelay: wait ? INCOMPLETE_COMMIT_DELAY_MS : 0 } },
          });
        }
        yield ev;
      }
    }
    return ReadableStream.from(filtered());
  }

  override async onUserTurnCompleted(_chatCtx: llm.ChatContext, newMessage: llm.ChatMessage): Promise<void> {
    // Chạy đúng một lần mỗi lượt (đã tắt preemptive generation), trước llmNode.
    // Anh nói chen lúc Gừng đang trả lời: bản Node của LiveKit báo câu trả lời bị ngắt (ConversationItemAdded)
    // SAU khi lượt mới chốt, nên phải chờ nó được ghi trước, không thì DB thành user, user, assistant và lượt
    // sau Claude báo lỗi 400 (tin cuối không phải của user). Đo bằng client giả: câu bị ngắt ghi sau 7ms.
    const speech = this.lastSpeech;
    if (speech && !speech.done()) await Promise.race([speech.waitForPlayout().catch(() => {}), sleep(2000)]);
    await Promise.race([this.savingReply, sleep(2000)]);
    this.lastUserText = newMessage.textContent ?? '';
    await memory.addMessage(this.conversationId, 'user', this.lastUserText);
  }

  override async llmNode(): Promise<ReadableStream<string>> {
    // Lịch sử lấy từ DB (không dùng chatCtx của LiveKit) để prompt giống hệt các
    // lượt trước → prompt cache của Claude trúng.
    const self = this;
    async function* reply(): AsyncGenerator<string> {
      const t0 = now();
      const [context, messages] = await memory.buildContext(self.userId, self.conversationId, self.lastUserText);
      const tCtx = now();
      let tFirst: number | null = null;
      if (self.sinceSpoke() > ECHO_KEEP_SEC) self.said = '';
      try {
        for await (const chunk of streamReply(context, messages)) {
          tFirst ??= now();
          self.said += chunk;
          yield chunk;
        }
        log.info(
          `Độ trễ LLM: ngữ cảnh ${(tCtx - t0).toFixed(2)}s, chữ đầu +${((tFirst ?? tCtx) - tCtx).toFixed(2)}s, ` +
          `xong +${(now() - tCtx).toFixed(2)}s`,
        );
      } catch (err) {
        log.error('Lỗi khi gọi LLM', err);
        yield FALLBACK_REPLY;
      }
    }
    return ReadableStream.from(reply());
  }
}

/** Mỗi loại việc nền (trình duyệt, sửa code, Coco) đều có các hàm này cho agent. */
interface TaskModule {
  hasActive(userId: string): Promise<boolean>;
  pendingAnnouncements(userId: string): Promise<Row[]>;
  markAnnounced(taskId: string): Promise<void>;
  unmarkAnnounced(taskId: string, result: string): Promise<void>;
}

const TASKS: [string, TaskModule, number][] = [
  ['browser', browser, BROWSER_WAIT_MAX_SEC],
  ['dev', dev, DEV_WAIT_MAX_SEC],
  ['local_ai', localAi, LOCAL_WAIT_MAX_SEC],
];

interface ProcData extends Record<string, unknown> {
  vad: silero.VAD;
}

export default defineAgent<ProcData>({
  // Giữ sẵn 1 process đã nạp VAD để phiên mới không phải chờ khởi động (~5s).
  prewarm: async (proc: JobProcess<ProcData>) => {
    proc.userData.vad = (await silero.VAD.load()) as silero.VAD;
  },

  entry: async (ctx: JobContext<ProcData>) => {
    // Mỗi job chạy trong process riêng nên phải mở kết nối Postgres trong process đó.
    await initDb();
    // Mỗi phiên là một process mới: lấy sẵn danh sách model trong lúc chờ anh nói câu đầu.
    spawn(chatModels.available(), log);
    const meta = JSON.parse(ctx.job.metadata || '{}');
    // Backend (/livekit/token) đã xác định tài khoản theo mã thiết bị và ghi vào metadata.
    const userId: string = meta.user_id;
    const convId = await memory.getOrCreateConversation(userId, meta.conversation_id ?? null);
    const agent = new Ginger(userId, convId);

    const inputOptions: Partial<voice.RoomInputOptions> = { audioSampleRate: 24000 };
    if (await accounts.getVoiceIsolation(userId)) {
      // Krisp lọc giọng người khác / nhạc (karaoke nhà bên…), giữ giọng gần micro nhất.
      // Gói free của LiveKit Cloud chỉ có 100 phút/tháng nên để người dùng tự bật trong Cài đặt.
      try {
        inputOptions.noiseCancellation = krisp.voiceIsolation();
        log.info('Bật lọc giọng xung quanh (Krisp)');
      } catch (err) {
        log.error('Không bật được lọc giọng xung quanh, chạy không lọc', err);
      }
    }
    const outputOptions: Partial<voice.RoomOutputOptions> = {
      // Tắt DTX cho giọng Ginger: mặc định hễ im (hết câu, ngắt giữa câu) là agent chỉ gửi gói
      // "tiếng ồn nền" (50 → 4 gói/giây), iPhone chuyển sang tự tạo tiếng nền thì kêu "bụp"
      // ngay khi dứt chữ cuối. Gửi đủ gói lúc im chỉ tốn thêm vài kbps.
      audioPublishOptions: new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE, dtx: false }),
    };

    const session = new voice.AgentSession({
      stt: new soniox.STT({
        apiKey: settings.sonioxApiKey,
        model: settings.sttModel,
        languageHints: ['vi', 'en'],
        // Cho STT biết tên "Gừng" (xem STT_CONTEXT trong voice.ts).
        context: STT_CONTEXT,
        // Bằng đúng tần số audio LiveKit đưa vào (24 kHz). Để 16 kHz thì phải resample, bộ
        // resample giữ lại ~1s audio → chốt lượt chậm thêm ~1,1s (đo ở bản Python).
        sampleRate: 24000,
        // Mặc định plugin chờ tới 2s sau khi ngừng nói mới chốt lượt; 500ms là mức thấp nhất.
        maxEndpointDelayMs: 500,
        // Không bật nhận diện ngôn ngữ: chốt lượt nhanh hơn.
        enableLanguageIdentification: false,
      }),
      tts: new soniox.TTS({
        apiKey: settings.sonioxApiKey, model: settings.ttsModel, language: 'vi', voice: settings.ttsVoice,
      }),
      llm: new NoLLM(),
      vad: ctx.proc.userData.vad,
      turnHandling: {
        turnDetection: 'stt',
        // Soniox đã chờ ngừng nói rồi mới báo endpoint, không cần chờ thêm.
        endpointing: { minDelay: 0 },
        // Ghi lượt vào DB ở onUserTurnCompleted; chạy LLM sớm sẽ làm rối thứ tự.
        preemptiveGeneration: { enabled: false },
        // Ngắt lời bằng VAD ngay trên server. Chế độ "adaptive" (mặc định) gửi audio lên
        // LiveKit Cloud để mô hình quyết định, từ VN hay bị quá thời gian → trễ vài giây.
        // VAD dễ nhầm tiếng ồn là giọng nói (Ginger dừng rồi 2s sau đọc tiếp), nên phải chờ
        // STT nghe ra ít nhất 1 chữ mới ngắt; app đã tự hạ giọng Ginger trong lúc chờ
        // (app/src/ducking.ts). Chữ đó còn qua bộ lọc tiếng vọng (isEcho: "ừ", "à" lẻ bị bỏ),
        // nên minDuration chỉ cần ngắn: Soniox thường ra chữ đầu sau ~0,3s.
        interruption: { mode: 'vad', minDuration: 300, minWords: 1 },
      },
      userAwayTimeout: AWAY_TIMEOUT_SEC,
      // Giữ mặc định aecWarmupDuration=3s: chỉ áp dụng MỘT lần mỗi phiên, tính từ câu trả lời
      // đầu tiên (không phải mỗi câu). Lúc đó khử tiếng vọng của điện thoại chưa ổn định, tiếng
      // Ginger vọng về agent trễ 1–2s; để 1s thì Ginger nghe nhầm chính mình thành lời anh nói.
    });

    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (!(item instanceof llm.ChatMessage)) return;
      // Độ trễ từng chặng do LiveKit đo (giây): xem mục "Độ trễ" trong CLAUDE.md.
      const m = Object.fromEntries(
        Object.entries(item.metrics ?? {})
          .filter(([k, v]) => typeof v === 'number' && /(Delay|Ttft|Ttfs|Ttfb)$/.test(k))
          .map(([k, v]) => [k, Math.round((v as number) * 100) / 100]),
      );
      if (Object.keys(m).length) log.info(`Độ trễ ${item.role}: ${JSON.stringify(m)}`);
      if (item.role !== 'assistant') return;
      // Bị ngắt lời thì LiveKit chỉ giữ phần đã kịp đọc.
      const text = (item.textContent ?? '').trim() || '…';
      const userText = agent.lastUserText;
      const saved = memory.addMessage(convId, 'assistant', text);
      agent.savingReply = saved.catch(() => {});
      spawn(saved.then(() => memory.updateMemory(userId, convId, userText, text)), log);
      // Gửi ID cuộc trò chuyện để lần sau app nối tiếp đúng cuộc này.
      spawn(ctx.room.localParticipant!.setAttributes({ conversation_id: convId }), log);
    });

    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => agent.onAgentState(ev.newState));
    session.on(voice.AgentSessionEventTypes.SpeechCreated, (ev) => {
      if (ev.source === 'generate_reply') agent.lastSpeech = ev.speechHandle;
    });

    /**
     * App còn trong phòng và đang gửi micro (tắt tiếng bằng nút vẫn tính). iOS đưa app ra nền hay mở
     * lại app thì phòng cũ còn treo vài giây mà không ai nghe: đọc kết quả vào đó là mất, và vì đã đánh
     * dấu đọc rồi nên backend cũng không gửi thông báo đẩy (log 21/11: "đã push" đọc vào phòng trống).
     */
    const userHere = (): boolean => {
      if (!agent.micReady) return false;
      for (const p of ctx.room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          if (pub.source === TrackSource.SOURCE_MICROPHONE && pub.track) return true;
        }
      }
      return false;
    };

    /**
     * Gừng đang làm việc anh giao (trình duyệt, sửa code, Coco) thì chờ đọc xong kết quả, rồi cho thêm một
     * khoảng im lặng để anh trả lời (vd. xác nhận đặt chỗ, đồng ý áp dụng) mới kết thúc phiên.
     */
    const endWhenIdle = async () => {
      const t0 = now();
      let waited = false;

      const busy = async () => {
        if (!userHere()) return false; // anh đã rời app: kết quả đi bằng thông báo đẩy (push.ts)
        for (const [, mod, limit] of TASKS) {
          if (now() - t0 < limit && ((await mod.hasActive(userId)) || (await mod.pendingAnnouncements(userId)).length)) {
            return true;
          }
        }
        return false;
      };

      while (await busy()) {
        if (!waited) log.info('Im lặng nhưng Gừng đang làm việc được giao, giữ phiên');
        waited = true;
        await sleep(ANNOUNCE_POLL_SEC * 1000);
      }
      if (waited) {
        await sleep((ANNOUNCE_POLL_SEC + 1) * 1000);
        while (session.agentState === 'speaking') await sleep(500);
        await sleep(AWAY_TIMEOUT_SEC * 1000);
        if (session.userState !== 'away') return;
      }
      log.info(`Người dùng im lặng ${AWAY_TIMEOUT_SEC}s, kết thúc phiên`);
      ctx.shutdown('user away');
    };

    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === 'away') spawn(endWhenIdle(), log);
    });

    // Kết quả đã đọc nhưng chưa chắc anh nghe hết. iOS treo app ngay khi ra nền (không có background audio),
    // app chưa kịp rời phòng nên LiveKit vẫn thấy track micro thêm 5–20s: `userHere` còn đúng lúc bắt đầu đọc
    // (log 21/11 14:52: đọc lúc :16, micro mới mất lúc :21). Nên chỉ coi là đã nghe khi đọc xong mà anh vẫn còn
    // trong phòng thêm CONFIRM_HEARD_SEC; không thì trả lại (unmark) để backend gửi thông báo đẩy.
    const unheard = new Map<string, [TaskModule, string]>();

    const returnUnheard = async (taskId: string) => {
      const item = unheard.get(taskId);
      unheard.delete(taskId);
      if (item) {
        log.info('Anh rời phòng trước khi nghe xong kết quả, để lại cho thông báo đẩy');
        await item[0].unmarkAnnounced(taskId, item[1]);
      }
    };

    const confirmHeard = async (taskId: string, handle: voice.SpeechHandle) => {
      await handle.waitForPlayout().catch(() => {});
      const end = now() + CONFIRM_HEARD_SEC;
      while (now() < end) {
        if (!userHere()) return returnUnheard(taskId);
        await sleep(500);
      }
      unheard.delete(taskId);
    };

    ctx.addShutdownCallback(async () => {
      for (const taskId of [...unheard.keys()]) await returnUnheard(taskId);
    });

    // Kết quả đã nằm trong lịch sử trò chuyện (worker ghi), ở đây chỉ đọc lên.
    const announceTaskResults = async () => {
      for (;;) {
        await sleep(ANNOUNCE_POLL_SEC * 1000);
        if (!userHere()) continue;
        try {
          for (const [name, mod] of TASKS) {
            for (const t of await mod.pendingAnnouncements(userId)) {
              await mod.markAnnounced(t.id);
              log.info(`Đọc kết quả ${name}: ${JSON.stringify(t.result)}`);
              agent.noteSaid(t.result);
              const handle = session.say(t.result, { addToChatCtx: false });
              unheard.set(t.id, [mod, t.result]);
              spawn(confirmHeard(t.id, handle), log);
            }
          }
        } catch (err) {
          log.error('Lỗi khi đọc kết quả việc nền', err);
        }
      }
    };

    const micReady = () => {
      // App giữ hiệu ứng "đang kết nối" tới khi thấy attribute này (LiveVoice.tsx).
      spawn(ctx.room.localParticipant!.setAttributes({ mic_ready: '1' }), log);
    };
    agent.onMicReady = micReady;

    const micReadyFallback = async () => {
      // Micro im tuyệt đối (bị tắt tiếng…) thì không bao giờ có khung khác 0: vẫn báo sẵn sàng.
      await sleep(MIC_READY_FALLBACK_SEC * 1000);
      if (!agent.micReady) {
        log.info(`Chưa thấy âm thanh từ micro sau ${MIC_READY_FALLBACK_SEC}s, vẫn báo sẵn sàng`);
        agent.micReady = true;
        micReady();
      }
    };

    // Không gọi ctx.connect() trước: session.start tự kết nối phòng (gọi trước thì lỡ bộ đệm micro của app).
    await session.start({ agent, room: ctx.room, inputOptions, outputOptions });

    // Nút dừng trên app (LiveVoice.tsx): ngắt câu đang đọc / lượt đang trả lời nhưng giữ phiên.
    // force: cả câu đọc kết quả việc nền cũng dừng. Phần đã đọc vẫn được lưu (ConversationItemAdded).
    ctx.room.localParticipant!.registerRpcMethod('stop_speaking', async (_data: RpcInvocationData) => {
      if (session.agentState === 'speaking' || session.agentState === 'thinking') {
        log.info('Anh bấm dừng, ngắt lượt trả lời');
        try {
          await session.interrupt({ force: true }).await;
        } catch (err) {
          log.error('Không ngắt được lượt trả lời', err);
        }
      }
      return 'ok';
    });
    await ctx.room.localParticipant!.setAttributes({ conversation_id: convId });
    spawn(micReadyFallback(), log);
    spawn(announceTaskResults(), log);
  },
});

// Chỉ process chính chạy CLI; process con của từng phiên nạp file này để lấy `entry` / `prewarm`.
if (import.meta.main) {
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: AGENT_NAME,
    numIdleProcesses: 1,
  }));
}

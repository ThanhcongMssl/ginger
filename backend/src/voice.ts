/**
 * Giọng nói qua Soniox: STT real-time (WebSocket) và TTS (REST).
 *
 * Luồng một lượt hold-to-talk (xem /voice trong main.ts):
 * app gửi PCM s16le qua WebSocket → chuyển tiếp sang Soniox STT → thả nút thì chốt
 * transcript → Claude trả lời từng câu → Soniox TTS ra mp3 → app phát dần mp3 qua
 * /voice/audio/{id} ngay khi byte đầu tiên về (không chờ tổng hợp xong).
 */

import { randomUUID } from 'node:crypto';
import { MPEGDecoder } from 'mpg123-decoder';
import WebSocket from 'ws';
import { settings } from './config.ts';
import { Semaphore, logger, spawn } from './util.ts';

const log = logger('tro-ly.voice');

const STT_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const TTS_URL = 'https://tts-rt.soniox.com/tts';

// Gợi ý cho Soniox STT: "Gừng" làm tên riêng hiếm gặp, gặp tiếng ồn thì hay bị nghe thành
// "Dừng", "Rừng", "Hương", "Gương" ("Gừng ơi" → "Dừng ngay"). Đo bằng câu TTS trộn ồn: không
// gợi ý sai 4/6 câu có "Gừng", có gợi ý đúng 6/6; "dừng lại", "đừng", "rừng", "mừng" vẫn đúng.
// "Dừa" là tên con mèo của người dùng (thêm sau, chưa đo).
export const STT_CONTEXT = {
  general: [
    { key: 'domain', value: 'trợ lý ảo giọng nói' },
    { key: 'assistant_name', value: 'Gừng' },
    { key: 'user_cat_name', value: 'Dừa' },
    { key: 'helper_ai_name', value: 'Coco' },
  ],
  text: 'Người dùng nói chuyện với trợ lý ảo tên là Gừng, hay gọi: Gừng ơi. Người dùng có con mèo tên là Dừa. Gừng có AI phụ tá tên là Coco.',
  terms: ['Gừng', 'Gừng ơi', 'Dừa', 'mèo Dừa', 'Coco', 'nhờ Coco'],
};

export class SttError extends Error {}

function auth(): Record<string, string> {
  if (!settings.sonioxApiKey) throw new SttError('Chưa cấu hình SONIOX_API_KEY');
  return { Authorization: `Bearer ${settings.sonioxApiKey}` };
}

/**
 * Một phiên nhận dạng cho một lượt nói.
 *
 * Bật endpoint detection của Soniox: khi người dùng ngừng nói, Soniox trả token `<end>`.
 * Ở chế độ rảnh tay (`stopAtEndpoint`) thì lượt chốt ngay tại đó; ở hold-to-talk thì
 * bỏ qua `<end>` và chờ app báo thả nút (`finishAudio`).
 */
export class SttSession {
  stopAtEndpoint = false;
  private ws: WebSocket | null = null;
  private reader: Promise<string> | null = null;
  private done = false;
  private onPartial?: (text: string) => Promise<void>;

  constructor(onPartial?: (text: string) => Promise<void>) {
    this.onPartial = onPartial;
  }

  async start(sampleRate: number, channels: number): Promise<void> {
    const ws = new WebSocket(STT_URL, { headers: auth() });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({
      model: settings.sttModel,
      audio_format: 's16le',
      sample_rate: sampleRate,
      num_channels: channels,
      language_hints: ['vi', 'en'],
      enable_endpoint_detection: true,
      context: STT_CONTEXT,
    }));
    this.reader = this.collect(ws);
    this.reader.then(() => { this.done = true; }, () => { this.done = true; });
  }

  private collect(ws: WebSocket): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const parts: string[] = [];
      let shown = '';
      const result = () => parts.join('').trim();
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.error_code) {
          reject(new SttError(`Soniox ${msg.error_type}: ${msg.error_message}`));
          return;
        }
        const pending: string[] = [];
        let endpoint = false;
        for (const tok of msg.tokens ?? []) {
          const text: string = tok.text ?? '';
          if (text === '<end>') endpoint = true;
          else if (text === '<fin>') continue;
          else if (tok.is_final) parts.push(text);
          else pending.push(text);
        }
        if (endpoint && this.stopAtEndpoint && result()) {
          resolve(result());
          return;
        }
        // Chữ tạm thời (gồm cả token chưa chốt) để app hiện ngay trong lúc nói.
        const partial = [...parts, ...pending].join('').trim();
        if (this.onPartial && partial !== shown) {
          shown = partial;
          void this.onPartial(partial);
        }
        if (msg.finished) resolve(result());
      });
      ws.on('close', () => resolve(result()));
      ws.on('error', reject);
    });
  }

  sendAudio(chunk: Buffer): void {
    if (this.ws && this.reader && !this.done && this.ws.readyState === WebSocket.OPEN) this.ws.send(chunk);
  }

  /** Thả nút: báo hết audio (frame text rỗng) để Soniox chốt nốt các token cuối. */
  finishAudio(): void {
    if (this.ws && this.reader && !this.done && this.ws.readyState === WebSocket.OPEN) this.ws.send('');
  }

  /** Transcript của lượt: khi tới endpoint (rảnh tay) hoặc khi Soniox chốt xong. */
  async result(): Promise<string> {
    if (!this.reader) return '';
    try {
      return await this.reader;
    } finally {
      this.close();
    }
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.done = true;
    ws?.close();
  }
}

// Soniox mặc định chỉ cho 3 request TTS đồng thời (quá thì 429). Cấp lượt theo thứ tự chờ,
// nên câu đầu tiên luôn được tổng hợp trước.
const ttsSlots = new Semaphore(settings.ttsMaxConcurrency);

const LEVEL_FRAME_SEC = 0.05;
const LEVEL_DECODE_EVERY = 6000; // byte mp3 (~0,3s audio)

/**
 * mp3 của một câu, nhận dần từ Soniox. Soniox sinh audio nhanh hơn tốc độ đọc
 * (byte đầu sau ~0,7s), nên app có thể phát ngay trong lúc còn đang tổng hợp.
 */
export class TtsAudio {
  data = Buffer.alloc(0);
  /** Âm lượng 0..1 theo từng khung LEVEL_FRAME_SEC, để app cho hiệu ứng nhún theo giọng. */
  levels: number[] = [];
  done = false;
  error: Error | null = null;
  private decodedAt = 0;
  private waiters: (() => void)[] = [];

  constructor(text: string) {
    spawn(this.run(text), log);
  }

  private async run(text: string): Promise<void> {
    try {
      await ttsSlots.run(async () => {
        const resp = await fetch(TTS_URL, {
          method: 'POST',
          headers: { ...auth(), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: settings.ttsModel, voice: settings.ttsVoice, language: 'vi', audio_format: 'mp3', text,
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (resp.status !== 200) throw new Error(`Soniox TTS ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
        for await (const chunk of resp.body ?? []) {
          this.data = Buffer.concat([this.data, chunk]);
          if (this.data.length - this.decodedAt >= LEVEL_DECODE_EVERY) await this.updateLevels(false);
          this.notify();
        }
      });
      await this.updateLevels(true);
    } catch (err) {
      log.error('Lỗi TTS', err);
      this.error = err as Error;
    } finally {
      this.done = true;
      this.notify();
    }
  }

  /** Giải mã lại phần mp3 đã có và tính RMS các khung mới. */
  private async updateLevels(final: boolean): Promise<void> {
    this.decodedAt = this.data.length;
    const decoder = new MPEGDecoder();
    let pcm: Float32Array;
    let rate: number;
    try {
      await decoder.ready;
      const out = decoder.decode(new Uint8Array(this.data));
      pcm = out.channelData[0] ?? new Float32Array();
      rate = out.sampleRate || 24000;
    } catch {
      return;
    } finally {
      decoder.free();
    }
    const frame = Math.round(rate * LEVEL_FRAME_SEC);
    let total = Math.floor(pcm.length / frame);
    if (!final) total -= 1; // khung cuối có thể chưa đủ dữ liệu
    const stride = Math.max(1, Math.round(rate / 4000)); // lấy mẫu thưa cho nhanh
    for (let i = this.levels.length; i < total; i++) {
      let sum = 0;
      let count = 0;
      for (let j = i * frame; j < (i + 1) * frame; j += stride) {
        sum += pcm[j] * pcm[j];
        count++;
      }
      const rms = Math.sqrt(sum / count);
      // Căn bậc hai để giọng nhỏ vẫn thấy nhún; giọng nói thường rơi vào 0,3–0,8.
      this.levels.push(Math.round(Math.min(1, Math.sqrt(rms) * 1.5) * 100) / 100);
    }
  }

  private notify(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Trả dần [vị trí khung bắt đầu, các giá trị mới] cho tới khi tổng hợp xong. */
  async *iterLevels(): AsyncGenerator<[number, number[]]> {
    let sent = 0;
    for (;;) {
      const changed = this.changed();
      if (sent < this.levels.length) {
        const fresh = this.levels.slice(sent);
        yield [sent, fresh];
        sent += fresh.length;
        continue;
      }
      if (this.done) return;
      await changed;
    }
  }

  async waitDone(): Promise<void> {
    while (!this.done) await this.changed();
  }

  /** Phát dần từ đầu: trả phần đã có, rồi chờ thêm cho tới khi xong. */
  async *iterBytes(): AsyncGenerator<Buffer> {
    let sent = 0;
    for (;;) {
      const changed = this.changed();
      if (sent < this.data.length) {
        const chunk = this.data.subarray(sent);
        sent += chunk.length;
        yield chunk;
        continue;
      }
      if (this.done) return;
      await changed;
    }
  }
}

// Hết câu: dấu câu (kèm ngoặc/nháy đóng) rồi tới khoảng trắng, hoặc xuống dòng.
const SENTENCE_END = /[.!?…]+["”’)\]]*\s+|\n+/g;

/**
 * Cắt text đang stream thành từng đoạn để đưa vào TTS.
 *
 * Gộp câu ngắn tới khi đủ `minChars` để giọng đọc không bị cụt.
 */
export class SentenceSplitter {
  private buf = '';
  private minChars: number;

  constructor(minChars = 20) {
    this.minChars = minChars;
  }

  feed(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    let start = 0;
    for (const m of this.buf.matchAll(SENTENCE_END)) {
      const end = m.index + m[0].length;
      const piece = this.buf.slice(start, end).trim();
      if (piece.length >= this.minChars) {
        out.push(piece);
        start = end;
      }
    }
    this.buf = this.buf.slice(start);
    return out;
  }

  flush(): string {
    const rest = this.buf.trim();
    this.buf = '';
    return rest;
  }
}

// Audio TTS chờ app tải về. Bắt đầu tổng hợp ngay khi có câu, app gọi GET sau.
// Không xoá sau lần tải đầu: trình phát iOS có thể gọi nhiều lần cho cùng một file.
const pending = new Map<string, TtsAudio>();
const AUDIO_TTL_SECONDS = 300;

export function queueTts(text: string): string {
  const audioId = randomUUID().replaceAll('-', '');
  pending.set(audioId, new TtsAudio(text));
  setTimeout(() => pending.delete(audioId), AUDIO_TTL_SECONDS * 1000).unref();
  return audioId;
}

export function getAudio(audioId: string): TtsAudio | undefined {
  return pending.get(audioId);
}

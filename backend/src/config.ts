import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BACKEND_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = resolve(BACKEND_DIR, '..');

// Nạp backend/.env (biến đã có sẵn trong môi trường thì giữ nguyên).
const envFile = resolve(BACKEND_DIR, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function req(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Thiếu biến môi trường ${name} (xem .env.example)`);
  return value;
}

const env = (name: string, fallback: string) => process.env[name] || fallback;
const num = (name: string, fallback: number) => Number(process.env[name] || fallback);

export const settings = {
  databaseUrl: req('DATABASE_URL'),
  anthropicApiKey: req('ANTHROPIC_API_KEY'),
  voyageApiKey: req('VOYAGE_API_KEY'),
  // Token tự đặt để app mobile gọi backend. Không phải API key của nhà cung cấp.
  appToken: req('APP_TOKEN'),

  // Model để trò chuyện chọn trong app (Cài đặt), xem chat_models.ts.
  // Model rẻ, nhanh cho việc nền: trích ký ức, tóm tắt.
  utilityModel: env('UTILITY_MODEL', 'claude-haiku-5-5'),
  embedModel: env('EMBED_MODEL', 'voyage-3.5'),

  userName: env('USER_NAME', 'anh'),
  recentMessages: num('RECENT_MESSAGES', 20),
  memoryTopK: num('MEMORY_TOP_K', 8),
  // Tổng số ký ức không quá mức này thì đưa hết vào prompt, không cần tìm theo vector.
  memoryInlineMax: num('MEMORY_INLINE_MAX', 40),
  // Bỏ qua ký ức có độ tương đồng thấp hơn ngưỡng này (cosine similarity).
  memoryMinSimilarity: num('MEMORY_MIN_SIMILARITY', 0.3),
  // Ký ức mới giống ký ức cũ hơn ngưỡng này thì cập nhật thay vì thêm mới.
  memoryDedupeSimilarity: num('MEMORY_DEDUPE_SIMILARITY', 0.88),
  // Tóm tắt lại cuộc trò chuyện sau mỗi N tin nhắn.
  summarizeEvery: num('SUMMARIZE_EVERY', 6),

  // Giọng nói (Soniox). Không bắt buộc lúc khởi động để /chat vẫn chạy khi chưa có key.
  sonioxApiKey: env('SONIOX_API_KEY', ''),
  sttModel: env('STT_MODEL', 'stt-rt-v6'),
  ttsModel: env('TTS_MODEL', 'tts-rt-v2'),
  ttsVoice: env('TTS_VOICE', 'Linh'),
  ttsMaxConcurrency: num('TTS_MAX_CONCURRENCY', 3),

  // LiveKit (rảnh tay có khử tiếng vọng). Agent trong src/agent.ts tự đọc 3 biến này.
  livekitUrl: env('LIVEKIT_URL', ''),
  livekitApiKey: env('LIVEKIT_API_KEY', ''),
  livekitApiSecret: env('LIVEKIT_API_SECRET', ''),

  // Trình duyệt cho Gừng thao tác (container `browser` trong docker-compose.yml, src/browser.ts).
  browserMcpUrl: env('BROWSER_MCP_URL', 'http://127.0.0.1:8931/mcp'),
  // Gừng tự sửa mã nguồn (src/dev.ts): chỉ các tài khoản này có tool dev_task (cách nhau dấu phẩy).
  devUserIds: new Set((process.env.DEV_USER_IDS ?? '').split(',').map((x) => x.trim()).filter(Boolean)),
  devModel: env('DEV_MODEL', 'opus'), // model của Claude Code (tên tắt của CLI)
  // AI mã nguồn mở trên máy (container `ollama` trong docker-compose.yml, src/local_ai.ts).
  ollamaUrl: env('OLLAMA_URL', 'http://127.0.0.1:11434'),
  localModel: env('LOCAL_MODEL', 'qwen3:4b-instruct'),

  // Thư mục bản web đã build của app.
  webDir: env('WEB_DIR', resolve(REPO_DIR, 'app', 'dist')),
  port: num('PORT', 8000),
};

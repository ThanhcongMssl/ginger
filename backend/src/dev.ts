/**
 * Gừng tự sửa mã nguồn của mình: anh nói yêu cầu, Claude Code sửa trên bản sao riêng, anh đồng ý thì áp dụng.
 *
 * Luồng (cùng kiểu browser.ts):
 * 1. Lúc trò chuyện, Claude gọi tool `dev_task` (chỉ tài khoản trong DEV_USER_IDS mới có tool này):
 *    ghi việc vào bảng `dev_tasks`, Gừng nói một câu ngắn rồi thôi.
 * 2. Worker (`node src/dev.ts`, dịch vụ ginger-dev) clone repo ra thư mục riêng, nhánh riêng, chạy
 *    `claude -p` (Claude Code, tính vào gói subscription qua CLAUDE_CODE_OAUTH_TOKEN) trong sandbox bwrap.
 * 3. Xong thì báo tóm tắt và hỏi từng bước, anh đồng ý mới làm:
 *    review → gộp vào main + khởi động lại dịch vụ (agent không lên thì tự quay về bản cũ)
 *    → ota (chỉ khi đổi app/) → push GitHub (quét thông tin riêng tư trước).
 *
 * An toàn:
 * - Claude Code chỉ chạy trong bwrap: thấy bản clone, node_modules (chỉ đọc), HOME riêng; không thấy
 *   repo gốc, .env, ~/.zshrc, ~/.ssh, ổ Windows, systemd, Docker.
 * - Sandbox không có mạng (--unshare-net): không tới được Postgres, cổng nào trên máy hay Internet. Lối ra duy
 *   nhất là proxy chạy trong worker này (unix socket), chỉ cho POST /v1/messages* tới api.anthropic.com và tự gắn
 *   token thật; trong sandbox chỉ có token giả, nên dù Claude bị nội dung lạ lừa cũng không lấy được token mang đi.
 *   Không cho WebFetch (mở trang lạ); WebSearch chạy phía Anthropic nên vẫn dùng được.
 * - Mọi bước chạm máy thật (gộp, khởi động lại, OTA, push) do code ở đây làm sau khi anh đồng ý, không
 *   phải Claude. Không chạy git ngoài sandbox trong bản clone (hook/config trong đó do Claude viết):
 *   code đi ra bằng git bundle.
 */

import { spawn as spawnProcess } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync,
} from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { address as addressFor } from './browser.ts';
import { REPO_DIR, settings } from './config.ts';
import { execute, initDb, query, queryOne, updateById, type Row } from './db.ts';
import type { ToolResult } from './llm.ts';
import * as memory from './memory.ts';
import { logger, sleep, vnDateTime } from './util.ts';

const log = logger('tro-ly.dev');

const REPO = REPO_DIR;
const HOME = homedir();
const DATA = join(HOME, '.local/share/ginger-dev');
const SB_HOME = join(DATA, 'home'); // HOME của Claude Code trong sandbox (phiên để --resume nằm ở đây)
const WT_ROOT = join(DATA, 'wt'); // bản clone của từng việc
const IO_ROOT = join(DATA, 'io'); // file bundle trao đổi giữa sandbox và repo gốc
// Mẫu thông tin riêng tư không được push (mỗi dòng một regex). Nằm ngoài repo vì chính nó là thông tin riêng.
const PUSH_DENY_FILE = join(HOME, '.config/ginger/push-deny.txt');
const API_SOCK = join(DATA, 'api.sock'); // proxy gắn token (ngoài sandbox), bind vào sandbox ở SB_SOCK
const SB_SOCK = '/run/ginger-api.sock';
const SB_PORT = 8787; // trong sandbox: 127.0.0.1:SB_PORT → SB_SOCK
const API_UPSTREAM = 'https://api.anthropic.com';
const API_PATHS = ['/v1/messages'];
const DUMMY_TOKEN = 'token-gia-trong-sandbox'; // proxy thay bằng token thật
// Proxy CONNECT cho việc cài gói: chỉ tới các kho gói này (cổng 443). npm đọc HTTPS_PROXY.
const REG_SOCK = join(DATA, 'reg.sock');
const SB_REG_SOCK = '/run/ginger-reg.sock';
const SB_REG_PORT = 8788;
// reactnative.directory: npx expo install tra thông tin gói ở đây.
const REGISTRY_HOSTS = new Set(['registry.npmjs.org', 'api.expo.dev', 'reactnative.directory']);
const OVL_ROOT = join(DATA, 'ovl'); // lớp ghi chồng lên node_modules thật, mỗi việc một bộ
// Chạy trong sandbox (node): chuyển từng cổng TCP 127.0.0.1 sang unix socket tương ứng
// (đối số: socket cổng socket cổng ...).
const FORWARDER = `const net = require('node:net');
const a = process.argv.slice(1);
for (let i = 0; i < a.length; i += 2) {
  const path = a[i];
  net.createServer((c) => {
    const u = net.connect(path);
    c.pipe(u); u.pipe(c);
    c.on('error', () => u.destroy()); u.on('error', () => c.destroy());
  }).listen(Number(a[i + 1]), '127.0.0.1');
}`;

const RUN_TIMEOUT_SEC = 1200;
const MAX_TURNS = 80;
const POLL_SEC = 1;
const HEALTH_WAIT_SEC = 45;
const HEALTH_MIN_SEC = 12; // dịch vụ phải chạy liền chừng này mới coi là lên được
const OTA_TIMEOUT_SEC = 900;
// Kết quả việc sửa code chờ được đọc lâu hơn trình duyệt: anh thường đã tắt app trong lúc chờ.
const ANNOUNCE_WINDOW = '2 hours';
const SERVICES = ['ginger-backend', 'ginger-agent', 'ginger-browser', 'ginger-local'];

const SYSTEM = `Bạn đang sửa mã nguồn của Ginger, tức chính trợ lý Gừng, theo yêu cầu người dùng nói bằng giọng
qua Gừng. Yêu cầu đi qua nhận dạng giọng nói nên có thể sai chữ: đoán theo ngữ cảnh code.

Môi trường:
- Bản clone riêng, nhánh riêng. Không có file .env, không thấy repo gốc, không khởi động lại dịch vụ hay
  push được (việc đó Gừng làm sau khi người dùng đồng ý). Không có mạng (không tới được DB hay backend thật);
  chỉ tìm web được bằng WebSearch và tải gói từ npm.
- Cài thư viện: backend \`npm install <gói>\` trong backend/; app: \`npx expo install <gói>\` trong app/.
  node_modules ở đây là bản riêng, cài thoải mái; lúc áp dụng Gừng tự cài vào bản thật. Thư viện native của app
  (có mã iOS) thì phải build lại app trên Mac, không đẩy qua mạng được: chỉ thêm khi thật cần và nói rõ trong tóm tắt.
- Kiểm tra: trong backend/: npx tsc; trong app/: npx tsc --noEmit và npx expo lint.
- Không ai trả lời giữa chừng nên đừng hỏi lại: thiếu thông tin thì chọn cách hợp lý nhất, nói rõ trong tóm tắt.
- Yêu cầu chỉ là câu hỏi về code (không cần sửa) thì trả lời, không sửa gì.
- Repo public: không đưa tên máy, email, địa chỉ, khoá hay token vào code.
- Xong thì commit trên nhánh hiện tại (git add -A rồi git commit, message tiếng Việt ngắn). Cập nhật
  CLAUDE.md nếu thay đổi đáng ghi lại.

Câu trả lời cuối cùng của bạn được đọc to cho người dùng, bạn nói thay Gừng (bỏ qua cách xưng "em" trong
CLAUDE.md): Gừng tự xưng "Gừng", gọi người dùng là "{address}". Văn nói tiếng Việt, 1–3 câu, không
markdown, không đường dẫn file hay tên hàm; nói đã đổi gì (người dùng sẽ thấy khác gì) và đã kiểm tra chưa.
Không hỏi có áp dụng không (Gừng tự hỏi sau).`;

// Tool Gừng (llm.streamReply) dùng để giao việc. Cố định để không lệch prompt cache.
export const DEV_TOOL = {
  name: 'dev_task',
  description:
    'Sửa mã nguồn của chính Gừng (app Ginger: backend, agent giọng nói, app điện thoại) theo yêu cầu ' +
    'người dùng. Dùng khi người dùng nhờ sửa lỗi, thêm tính năng hay đổi cách Gừng hoạt động bằng code, ' +
    'hoặc hỏi về code của Gừng. Chạy nền vài phút trên bản sao riêng; xong tự báo tóm tắt và hỏi người ' +
    'dùng có áp dụng không. Trước khi giao việc chỉ nói một câu ngắn kiểu "Dạ, Gừng sửa đây, xong Gừng ' +
    'báo nhé." rồi gọi tool, không nói thêm. ' +
    'action new: việc mới, instruction ghi đầy đủ đúng ý người dùng (sửa chỗ nghe nhầm rõ ràng). ' +
    'Khi Gừng đang hỏi người dùng (áp dụng, đẩy bản cập nhật app, push lên GitHub): đồng ý → approve; ' +
    'muốn sửa thêm hay sửa khác → revise kèm lời dặn trong instruction; bảo thôi → cancel.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['new', 'approve', 'revise', 'cancel'] },
      instruction: { type: 'string', description: 'new / revise: yêu cầu. approve / cancel: bỏ trống.' },
    },
    required: ['action'],
  },
};

const ACTIVE = ['queued', 'running', 'approved', 'waiting'];

class Cancelled extends Error {}

export function allowed(userId: string | null): boolean {
  return userId !== null && settings.devUserIds.has(userId);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- Phía Gừng (backend /chat và agent giọng nói) ----------

/** Chạy tool dev_task. Trả [làm được không, lời ngắn cho Claude — không đọc to]. */
export async function handleTool(userId: string, conversationId: string, args: any): Promise<ToolResult> {
  if (!allowed(userId)) return [false, 'Tài khoản này không được sửa mã nguồn.'];
  const action = args?.action;
  const text = String(args?.instruction ?? '').trim();
  const active = await queryOne(
    'SELECT id, status, stage, instruction FROM dev_tasks WHERE user_id = $1 AND status = ANY($2) ' +
    'ORDER BY created_at DESC LIMIT 1', [userId, ACTIVE],
  );
  const waiting = active !== null && active.status === 'waiting';
  if (action === 'cancel') {
    if (!active) return [false, 'Không có việc sửa code nào đang làm.'];
    await execute(
      "UPDATE dev_tasks SET status = 'cancelled', finished_at = now(), announced = true WHERE id = $1", [active.id],
    );
    log.info(`Huỷ việc ${active.id}`);
    return [true, 'Đã huỷ.'];
  }
  if (action === 'approve') {
    if (!waiting) return [false, 'Không có việc sửa code nào đang chờ người dùng đồng ý.'];
    await execute("UPDATE dev_tasks SET status = 'approved', announced = false WHERE id = $1", [active!.id]);
    log.info(`Người dùng đồng ý việc ${active!.id} (bước ${active!.stage})`);
    return [true, 'Đã chuyển, Gừng đang làm. Kết quả sẽ tự báo.'];
  }
  if (!text) return [false, 'Thiếu instruction.'];
  if (action === 'revise') {
    if (!waiting || active!.stage !== 'review') {
      return [false, 'Không có bản sửa nào đang chờ duyệt. Muốn sửa thêm thì giao việc mới (action new).'];
    }
    await execute(
      "UPDATE dev_tasks SET status = 'queued', pending_input = $1, announced = false WHERE id = $2", [text, active!.id],
    );
    log.info(`Sửa thêm việc ${active!.id}: ${JSON.stringify(text)}`);
    return [true, 'Đã chuyển lời dặn, Gừng đang sửa tiếp. Kết quả sẽ tự báo.'];
  }
  if (active && !waiting) {
    return [false, `Đang sửa dở việc khác: ${JSON.stringify(active.instruction)}. Nói người dùng chờ xong, ` +
      'hoặc huỷ việc đó (action cancel) rồi giao lại.'];
  }
  if (waiting) {
    // việc mới thay cho việc đang chờ (bỏ các bước còn lại của việc cũ)
    await execute(
      "UPDATE dev_tasks SET status = 'cancelled', finished_at = now(), announced = true WHERE id = $1", [active!.id],
    );
  }
  const row = await queryOne(
    'INSERT INTO dev_tasks (user_id, conversation_id, instruction) VALUES ($1, $2, $3) RETURNING id',
    [userId, conversationId, text],
  );
  log.info(`Giao việc ${row!.id}: ${JSON.stringify(text)}`);
  return [true, 'Đã giao việc, Gừng đang sửa code. Kết quả sẽ tự báo cho người dùng, bạn không cần chờ.'];
}

export async function statusForPrompt(userId: string): Promise<string> {
  if (!allowed(userId)) return '';
  const row = await queryOne(
    'SELECT status, stage, instruction, progress, result, created_at FROM dev_tasks ' +
    'WHERE user_id = $1 AND status = ANY($2) ORDER BY created_at DESC LIMIT 1', [userId, ACTIVE],
  );
  if (!row) return '';
  const what = `việc sửa code «${row.instruction}»`;
  if (row.status === 'waiting') return `Gừng đang chờ người dùng trả lời cho ${what}: ${row.result}`;
  if (row.status === 'approved') {
    const step: Record<string, string> = { review: 'gộp và khởi động lại', ota: 'đẩy bản cập nhật app', push: 'push lên GitHub' };
    return `Gừng đang ${step[row.stage]} cho ${what}.`;
  }
  const secs = Math.floor((Date.now() - row.created_at.getTime()) / 1000);
  const out = `Gừng đang làm ${what} (đã ${Math.floor(secs / 60)} phút)`;
  return out + (row.progress ? `, bước gần nhất: ${row.progress}.` : '.');
}

export async function pendingAnnouncements(userId: string): Promise<Row[]> {
  if (!allowed(userId)) return [];
  return query(
    'SELECT id, result FROM dev_tasks WHERE user_id = $1 AND NOT announced ' +
    "AND status IN ('done', 'waiting', 'failed') AND result IS NOT NULL " +
    `AND finished_at > now() - interval '${ANNOUNCE_WINDOW}' ORDER BY finished_at`, [userId],
  );
}

export async function hasActive(userId: string): Promise<boolean> {
  if (!allowed(userId)) return false;
  const row = await queryOne(
    "SELECT 1 FROM dev_tasks WHERE user_id = $1 AND status IN ('queued', 'running', 'approved') LIMIT 1", [userId],
  );
  return row !== null;
}

export async function markAnnounced(taskId: string): Promise<void> {
  await execute('UPDATE dev_tasks SET announced = true WHERE id = $1', [taskId]);
}

/**
 * Agent đọc mà anh không nghe hết (rời app giữa chừng): trả lại cho thông báo đẩy / phiên sau đọc lại.
 * So result để không đụng tới kết quả mới hơn của cùng việc.
 */
export async function unmarkAnnounced(taskId: string, result: string): Promise<void> {
  await execute('UPDATE dev_tasks SET announced = false WHERE id = $1 AND result = $2', [taskId, result]);
}

// ---------- Chạy lệnh ----------

/** Lệnh tin cậy ngoài sandbox. Trả [mã thoát, stdout+stderr]. */
function run(
  args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutSec?: number } = {},
): Promise<[number, string]> {
  const timeoutSec = opts.timeoutSec ?? 120;
  return new Promise((resolve) => {
    const p = spawnProcess(args[0], args.slice(1), { cwd: opts.cwd, env: opts.env ?? process.env });
    const out: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => out.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill('SIGKILL');
    }, timeoutSec * 1000);
    p.on('error', (err) => {
      clearTimeout(timer);
      resolve([-1, String(err)]);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) resolve([-1, `Quá ${timeoutSec}s: ${args.slice(0, 3).join(' ')}`]);
      else resolve([code ?? -1, Buffer.concat(out).toString('utf8')]);
    });
  });
}

const git = (args: string[], timeoutSec = 60) => run(['git', '-C', REPO, ...args], { timeoutSec });

function nodeBin(): string {
  const root = join(HOME, '.local/share/fnm/node-versions');
  if (existsSync(root)) {
    const found = readdirSync(root).sort().map((v) => join(root, v, 'installation/bin')).filter((d) => existsSync(d));
    if (found.length) return found[found.length - 1];
  }
  return dirname(realpathSync(process.execPath));
}

const claudeBin = () => realpathSync(join(HOME, '.local/bin/claude'));

/**
 * Hộp cát: hệ thống chỉ đọc, không mạng, HOME riêng; giấu nhà anh, /mnt (ổ Windows, chạy được .exe),
 * /run (systemd, Docker socket). api / reg: cho tới proxy Anthropic / proxy kho gói.
 */
function sandbox(binds: string[], chdir: string, api = false, reg = false): string[] {
  const a = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--tmpfs', '/run', '--tmpfs', '/mnt', '--tmpfs', HOME];
  if (api) a.push('--bind', API_SOCK, SB_SOCK);
  if (reg) a.push('--bind', REG_SOCK, SB_REG_SOCK);
  for (const d of [join(HOME, '.local/share/claude'), join(HOME, '.local/share/fnm')]) {
    if (existsSync(d)) a.push('--ro-bind', d, d);
  }
  a.push('--bind', SB_HOME, SB_HOME, ...binds);
  return [...a, '--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session',
    '--chdir', chdir, '--'];
}

/**
 * Sandbox của một việc: bản clone + thư mục io; node_modules (backend, app) là lớp ghi chồng lên bản thật
 * (cài gói thoải mái, bản thật không đổi).
 */
function bwrap(wt: string, io: string, api = false, reg = false): string[] {
  const binds: string[] = [];
  for (const d of [wt, io]) binds.push('--bind', d, d);
  for (const [name, src, dst] of [
    ['be', join(REPO, 'backend/node_modules'), join(wt, 'backend/node_modules')],
    ['nm', join(REPO, 'app/node_modules'), join(wt, 'app/node_modules')],
  ]) {
    if (!existsSync(src)) continue;
    const up = join(OVL_ROOT, basename(wt), name, 'up');
    const work = join(OVL_ROOT, basename(wt), name, 'work');
    mkdirSync(up, { recursive: true });
    mkdirSync(work, { recursive: true });
    binds.push('--overlay-src', src, '--overlay', up, work, dst);
  }
  return sandbox(binds, wt, api, reg);
}

/** Bật bộ chuyển cổng tới proxy trong sandbox rồi mới chạy lệnh. */
function withNet(cmd: string[], api: boolean, reg: boolean): string[] {
  const pairs = [...(api ? [SB_SOCK, String(SB_PORT)] : []), ...(reg ? [SB_REG_SOCK, String(SB_REG_PORT)] : [])];
  const ports = pairs.filter((_, i) => i % 2 === 1).join(' ');
  const boot = `node -e "$FORWARDER" ${pairs.join(' ')} & ` +
    `for p in ${ports}; do for i in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null && break; ` +
    'sleep 0.1; done; done; exec "$@"';
  return ['bash', '-c', boot, '_', ...cmd];
}

async function identity(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, names] of [
    ['user.name', ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']],
    ['user.email', ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']],
  ] as const) {
    const [, v] = await git(['config', key]);
    for (const n of names) out[n] = v.trim();
  }
  return out;
}

async function sbEnv(api = false, reg = false): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    PATH: `${nodeBin()}:/usr/local/bin:/usr/bin:/bin`, HOME: SB_HOME,
    LANG: 'C.UTF-8', TERM: 'dumb', DISABLE_AUTOUPDATER: '1', EXPO_NO_TELEMETRY: '1',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false',
    FORWARDER, ...(await identity()),
  };
  if (!reg) {
    env.NPM_CONFIG_OFFLINE = 'true';
  } else {
    const proxy = `http://127.0.0.1:${SB_REG_PORT}`;
    Object.assign(env, {
      HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    });
  }
  if (api) {
    // token giả: proxy thay bằng token thật
    Object.assign(env, {
      CLAUDE_CODE_OAUTH_TOKEN: DUMMY_TOKEN, ANTHROPIC_BASE_URL: `http://127.0.0.1:${SB_PORT}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
  }
  return env;
}

/** Chạy một đoạn bash trong sandbox (thao tác git, kiểm tra kiểu trên bản clone). */
async function sb(wt: string, io: string, script: string, timeoutSec = 300, args: string[] = []): Promise<[number, string]> {
  return run([...bwrap(wt, io), 'bash', '-c', script, '_', ...args], { env: await sbEnv(), timeoutSec });
}

const tail = (text: string, n = 40) => text.trim().split('\n').slice(-n).join('\n');

// ---------- Proxy gắn token ----------

const HOP = new Set(['host', 'authorization', 'x-api-key', 'content-length', 'transfer-encoding', 'connection', 'accept-encoding']);

async function proxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (req.method !== 'POST' || !API_PATHS.some((p) => path.startsWith(p))) {
    log.warn(`Proxy chặn ${req.method} ${path}`);
    res.writeHead(403).end('Không được phép');
    return;
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
  }
  headers.authorization = `Bearer ${process.env.CLAUDE_CODE_OAUTH_TOKEN ?? ''}`;
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    const up = await fetch(API_UPSTREAM + req.url, { method: 'POST', headers, body: Buffer.concat(chunks) });
    const out: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (!['content-length', 'transfer-encoding', 'content-encoding', 'connection'].includes(k)) out[k] = v;
    });
    res.writeHead(up.status, out);
    if (up.body) Readable.fromWeb(up.body as import('node:stream/web').ReadableStream).pipe(res);
    else res.end();
  } catch (err) {
    log.warn(`Proxy lỗi: ${(err as Error).message}`);
    res.writeHead(502).end();
  }
}

/** Proxy CONNECT: chỉ mở đường hầm TLS tới REGISTRY_HOSTS:443. */
function registryConn(c: Socket): void {
  let head = Buffer.alloc(0);
  const timer = setTimeout(() => c.destroy(), 10_000);
  const onData = (d: Buffer) => {
    head = Buffer.concat([head, d]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) {
      if (head.length > 16384) c.destroy();
      return;
    }
    clearTimeout(timer);
    c.off('data', onData);
    const parts = head.subarray(0, end).toString('latin1').split('\r\n')[0].split(/\s+/);
    const target = parts[1] ?? '';
    const i = target.lastIndexOf(':');
    const [host, port] = i < 0 ? ['', ''] : [target.slice(0, i), target.slice(i + 1)];
    if (parts[0] !== 'CONNECT' || !REGISTRY_HOSTS.has(host) || port !== '443') {
      log.warn(`Proxy kho gói chặn ${parts.slice(0, 2).join(' ').slice(0, 200)}`);
      c.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const rest = head.subarray(end + 4);
    const u = netConnect({ host, port: 443, timeout: 15_000 }, () => {
      u.setTimeout(0);
      c.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (rest.length) u.write(rest);
      c.pipe(u);
      u.pipe(c);
    });
    u.on('timeout', () => u.destroy());
    u.on('error', (err) => {
      log.info(`Proxy kho gói: ${err.message}`);
      c.destroy();
    });
    c.on('error', () => u.destroy());
  };
  c.on('data', onData);
  c.on('error', () => {});
}

function listenUnix(server: { listen(path: string, cb: () => void): unknown; once(ev: 'error', cb: (e: Error) => void): unknown }, path: string): Promise<void> {
  if (existsSync(path)) unlinkSync(path);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      chmodSync(path, 0o600);
      resolve();
    });
  });
}

async function startProxy(): Promise<void> {
  await listenUnix(createHttpServer((req, res) => void proxy(req, res)), API_SOCK);
  await listenUnix(createNetServer(registryConn), REG_SOCK);
}

// ---------- Worker ----------

const setTask = (taskId: string, cols: Record<string, unknown>) => updateById('dev_tasks', taskId, cols);

async function taskStatus(taskId: string): Promise<string> {
  const row = await queryOne('SELECT status FROM dev_tasks WHERE id = $1', [taskId]);
  return row?.status ?? 'cancelled';
}

/** Kết thúc một bước: ghi lời Gừng vào cuộc trò chuyện, agent giọng nói sẽ đọc lên. */
async function say(task: Row, status: string, message: string, cols: Record<string, unknown> = {}): Promise<void> {
  if (task.conversation_id) await memory.addMessage(task.conversation_id, 'assistant', message);
  await setTask(task.id, { status, result: message, finished_at: new Date(), progress: null, announced: false, ...cols });
  log.info(`Việc ${task.id} ${status}: ${message}`);
}

/** Bước Claude Code đang làm, để Gừng trả lời được "tới đâu rồi". */
function brief(block: { name?: string; input?: Record<string, unknown> }): string {
  const name = block.name ?? '';
  const inp = block.input ?? {};
  if (typeof inp.file_path === 'string') return `${name} ${basename(inp.file_path)}`;
  if (name === 'Bash') return `chạy lệnh ${inp.description || String(inp.command ?? '').slice(0, 80)}`;
  return name;
}

/** Chạy `claude -p` trong sandbox. Trả [thành công, câu trả lời cuối, session_id]. */
async function runClaudeCode(
  task: Row, wt: string, io: string, prompt: string, sessionId: string | null, address: string,
): Promise<[boolean, string, string | null]> {
  const cmd = [claudeBin(), '-p', prompt, '--output-format', 'stream-json', '--verbose',
    '--model', settings.devModel, '--dangerously-skip-permissions', '--disallowedTools', 'WebFetch',
    '--max-turns', String(MAX_TURNS), '--append-system-prompt', SYSTEM.replace('{address}', address)];
  if (sessionId) cmd.push('--resume', sessionId);
  const full = [...bwrap(wt, io, true, true), ...withNet(cmd, true, true)];
  const proc = spawnProcess(full[0], full.slice(1), { env: await sbEnv(true, true), detached: true });
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid!, sig);
    } catch { /* đã thoát */ }
  };
  let result: Record<string, any> = {};
  let cancelled = false;
  let timedOut = false;
  const errChunks: Buffer[] = [];
  proc.stderr.on('data', (d: Buffer) => errChunks.push(d));
  const exited = new Promise<number | null>((resolve) => proc.on('close', resolve));

  const watcher = setInterval(() => {
    void taskStatus(task.id).then((s) => {
      if (s === 'cancelled' && !cancelled) {
        cancelled = true;
        killGroup('SIGTERM');
      }
    });
  }, 3000);
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup('SIGKILL');
  }, RUN_TIMEOUT_SEC * 1000);
  const t0 = Date.now();
  let code: number | null = null;
  try {
    for await (const line of createInterface({ input: proc.stdout })) {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'system' && ev.session_id && !sessionId) {
        sessionId = ev.session_id;
        await setTask(task.id, { session_id: sessionId });
      } else if (ev.type === 'assistant') {
        for (const b of ev.message?.content ?? []) {
          if (b.type === 'tool_use') {
            const step = brief(b);
            log.info(`Việc ${task.id}: ${step}`);
            await setTask(task.id, { progress: step });
          }
        }
      } else if (ev.type === 'result') {
        result = ev;
      }
    }
    code = await exited;
  } finally {
    clearInterval(watcher);
    clearTimeout(timer);
  }
  if (timedOut) return [false, 'Việc này lâu quá nên Gừng dừng lại rồi.', sessionId];
  if (cancelled) throw new Cancelled();
  const err = Buffer.concat(errChunks).toString('utf8');
  log.info(`Việc ${task.id}: Claude Code ${Math.round((Date.now() - t0) / 1000)}s, ${result.num_turns} lượt, ` +
    `giá ước tính theo API ${result.total_cost_usd} USD, mã thoát ${code}`);
  const text = String(result.result ?? '').trim();
  if (result.is_error || !text) {
    log.warn(`Việc ${task.id} lỗi Claude Code: ${text.slice(0, 500)} | ${tail(err, 10)}`);
    return [false, 'Phần sửa code của Gừng bị lỗi, có thể đã hết lượt dùng của gói, nên chưa làm xong.', sessionId];
  }
  return [true, text, result.session_id ?? sessionId];
}

async function changedFiles(wt: string, io: string, base: string, msg: string): Promise<[number, string[]]> {
  const script = `set -e; git add -A; git diff --cached --quiet || git commit -qm "$1"; git diff --name-only ${base}..HEAD`;
  const [rc, out] = await sb(wt, io, script, 300, [msg]);
  return [rc, rc === 0 ? out.split('\n').filter((f) => f.trim()) : []];
}

async function runClaude(task: Row, revise: string | null): Promise<void> {
  const tid: string = task.id;
  const short = tid.slice(0, 8);
  const wt = join(WT_ROOT, short);
  const io = join(IO_ROOT, short);
  mkdirSync(io, { recursive: true });
  const address = await addressFor(task.user_id);
  let base: string = task.base_commit;
  let prompt: string;
  if (!task.session_id) {
    rmSync(wt, { recursive: true, force: true });
    const [rc, out] = await run(['git', 'clone', '-q', '--no-hardlinks', REPO, wt]);
    if (rc) throw new Error(out);
    // Bản clone vừa tạo, Claude chưa đụng vào: chạy git ngoài sandbox ở đây còn an toàn.
    await run(['git', '-C', wt, 'checkout', '-q', '-b', `gung/${short}`]);
    await run(['git', '-C', wt, 'remote', 'remove', 'origin']);
    base = (await run(['git', '-C', wt, 'rev-parse', 'HEAD']))[1].trim();
    await setTask(tid, { base_commit: base });
    prompt = `Bây giờ là ${vnDateTime(new Date())}.\n\nYêu cầu của người dùng: ${task.instruction}`;
  } else {
    prompt = `Người dùng dặn thêm: ${revise}`;
    if (task.last_error) {
      prompt += `\n\nLần áp dụng trước bị lỗi, Gừng đã quay về bản cũ. Log:\n${task.last_error}`;
      await setTask(tid, { last_error: null });
    }
  }
  let sessionId: string | null = task.session_id;
  let files: string[] = [];
  let text = '';
  let clean = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let ok: boolean;
    [ok, text, sessionId] = await runClaudeCode(task, wt, io, prompt, sessionId, address);
    if (!ok) {
      await say(task, 'failed', text);
      return;
    }
    [, files] = await changedFiles(wt, io, base, `Gừng: ${task.instruction.slice(0, 70)}`);
    // Đổi code backend thì kiểm tra kiểu cả backend (Node chạy thẳng .ts, lỗi kiểu chỉ lộ ra lúc chạy).
    if (!files.some((f) => f.startsWith('backend/') && (f.endsWith('.ts') || f.endsWith('.json')))) {
      clean = true;
      break;
    }
    const [rc, out] = await sb(wt, io, 'cd backend && npx --no-install tsc');
    if (rc === 0) {
      clean = true;
      break;
    }
    log.info(`Việc ${tid}: lỗi kiểu TypeScript, cho Claude sửa lại`);
    prompt = `Kiểm tra kiểu (cd backend && npx tsc) bị lỗi, sửa cho hết rồi commit:\n${tail(out)}`;
  }
  if (!clean) {
    await say(task, 'failed', 'Gừng sửa mãi code vẫn còn lỗi nên dừng lại, chưa áp dụng gì.');
    return;
  }
  if (!files.length) {
    await say(task, 'done', text);
    return;
  }
  let q = `Áp dụng luôn nhé ${address}?`;
  if (files.some((f) => f.startsWith('backend/src/'))) q = `Lúc áp dụng Gừng phải khởi động lại nên cuộc gọi sẽ ngắt một lát. ${q}`;
  await say(task, 'waiting', `${text} ${q}`, { stage: 'review', files });
}

/**
 * Cài gói mới vào node_modules thật. Chạy trong sandbox (chỉ thấy đúng thư mục cần ghi, mạng chỉ tới
 * kho gói), vì cài gói là chạy script của gói (postinstall). Trả log nếu lỗi.
 */
async function installMain(files: string[], io: string): Promise<string | null> {
  const jobs: [string[], string][] = [];
  for (const [dir, key] of [['backend', 'be'], ['app', 'npm']] as const) {
    if (!files.includes(`${dir}/package.json`) && !files.includes(`${dir}/package-lock.json`)) continue;
    const d = join(io, key);
    mkdirSync(d, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(REPO, dir, f), join(d, f));
    const nm = join(REPO, dir, 'node_modules');
    mkdirSync(nm, { recursive: true });
    jobs.push([['--bind', d, d, '--bind', nm, join(d, 'node_modules')], d]);
  }
  for (const [binds, cwd] of jobs) {
    const [rc, out] = await run(
      [...sandbox(binds, cwd, false, true), ...withNet(['npm', 'install', '--loglevel=error'], false, true)],
      { env: await sbEnv(false, true), timeoutSec: 900 },
    );
    log.info(`Cài gói vào bản thật (${basename(cwd)}): mã thoát ${rc}`);
    if (rc) return out;
  }
  return null;
}

/**
 * Chờ các dịch vụ lên lại. Trả null nếu ổn, không thì tên dịch vụ lỗi + log.
 *
 * Dịch vụ chết lúc khởi động vẫn "active" vài giây đầu (Type=simple) rồi systemd tự chạy lại (PID mới), nên
 * chỉ coi là ổn khi đã qua HEALTH_MIN_SEC mà mọi dịch vụ vẫn active với cùng PID như lần xem trước.
 */
async function health(since: Date, restarted: string[]): Promise<string | null> {
  const t0 = Date.now();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ` +
    `${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`;
  let bad: string | null = restarted[0];
  let prev: Record<string, string> = {};
  while (Date.now() - t0 < HEALTH_WAIT_SEC * 1000) {
    await sleep(3000);
    bad = null;
    const pids: Record<string, string> = {};
    for (const svc of restarted) {
      const [, out] = await run(['systemctl', '--user', 'show', '-p', 'ActiveState', '-p', 'MainPID', '--value', svc]);
      const [state = '', pid = ''] = out.split(/\s+/).filter(Boolean);
      pids[svc] = pid;
      if (state !== 'active' || pid === '' || pid === '0' || (prev[svc] ?? pid) !== pid) {
        bad = svc;
        break;
      }
    }
    prev = pids;
    if (bad === null && restarted.includes('ginger-backend')) {
      try {
        const r = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(3000) });
        if (r.status !== 200) bad = 'ginger-backend';
      } catch {
        bad = 'ginger-backend';
      }
    }
    if (bad === null && restarted.includes('ginger-agent')) {
      const [, logOut] = await run(['journalctl', '--user', '-u', 'ginger-agent', '--since', stamp, '-o', 'cat']);
      if (!logOut.includes('registered worker')) bad = 'ginger-agent';
    }
    if (bad === null && Date.now() - t0 >= HEALTH_MIN_SEC * 1000) return null;
  }
  const svc = bad ?? restarted[0];
  const [, logOut] = await run(['journalctl', '--user', '-u', svc, '--since', stamp, '-o', 'cat', '--no-pager']);
  return `${svc}:\n${tail(logOut)}`;
}

async function apply(task: Row, address: string): Promise<void> {
  const tid: string = task.id;
  const short = tid.slice(0, 8);
  const wt = join(WT_ROOT, short);
  const io = join(IO_ROOT, short);
  mkdirSync(io, { recursive: true });
  await sleep(4000); // để Gừng nói xong câu "Dạ" trước khi agent bị khởi động lại
  const [, branch] = await git(['symbolic-ref', '--short', 'HEAD']);
  if (branch.trim() !== 'main') {
    await say(task, 'waiting', `Repo đang không ở nhánh main nên Gừng chưa gộp được. ${cap(address)} ` +
      'chuyển về main rồi bảo Gừng áp dụng lại nhé.');
    return;
  }
  for (const f of readdirSync(io)) if (f.endsWith('.bundle')) unlinkSync(join(io, f));
  let [rc, out] = await git(['bundle', 'create', '-q', join(io, 'main.bundle'), 'main']);
  if (rc) throw new Error(out);
  // Đưa nhánh của Gừng lên main mới nhất (trong sandbox), xuất ra bundle.
  [rc, out] = await sb(wt, io,
    `set -e; git fetch -q ${io}/main.bundle +main:refs/remotes/up/main; ` +
    'git rebase -q up/main >/dev/null 2>&1 || { git rebase --abort; git rev-parse up/main; exit 3; }; ' +
    `git branch -f gung-out HEAD; git bundle create -q ${io}/out.bundle up/main..gung-out; git rev-parse up/main`);
  const lastLine = () => out.trim().split(/\s+/).pop() ?? '';
  if (rc === 3) {
    await setTask(tid, {
      base_commit: lastLine(),
      last_error: 'Rebase lên up/main (main mới nhất) bị xung đột. Hãy rebase lên up/main, giải quyết xung đột rồi commit.',
    });
    await say(task, 'waiting', 'Trên main vừa có thay đổi đụng vào cùng chỗ Gừng sửa nên chưa gộp được. ' +
      `Gừng sửa lại cho khớp nhé ${address}?`);
    return;
  }
  if (rc) throw new Error(out);
  await setTask(tid, { base_commit: lastLine() });
  [rc, out] = await git(['fetch', '-q', join(io, 'out.bundle'), `+gung-out:refs/gung/${short}`]);
  if (rc) throw new Error(out);
  const old = (await git(['rev-parse', 'HEAD']))[1].trim();
  [rc, out] = await git(['merge', '--ff-only', '-q', `refs/gung/${short}`]);
  if (rc) {
    log.warn(`Việc ${tid}: gộp không được: ${out}`);
    await say(task, 'waiting', 'Gừng chưa gộp được vì trong repo đang có chỗ sửa dở trùng file. ' +
      `${cap(address)} cất phần đó đi rồi bảo Gừng áp dụng lại nhé.`);
    return;
  }
  const fresh = (await git(['rev-parse', 'HEAD']))[1].trim();
  const files = (await git(['diff', '--name-only', old, fresh]))[1].split('\n').filter(Boolean);
  await setTask(tid, { applied_from: old, applied_to: fresh });
  log.info(`Việc ${tid}: đã gộp ${old.slice(0, 7)}..${fresh.slice(0, 7)} (${files.length} file)`);

  const rollback = async (reason: string, restart: string[]) => {
    log.warn(`Việc ${tid}: quay về ${old.slice(0, 7)}: ${reason}`);
    await git(['reset', '--keep', old]);
    if (restart.length) await run(['systemctl', '--user', 'restart', ...restart]);
    await setTask(tid, { last_error: reason, applied_to: null });
  };

  const backend = files.some((f) => f.startsWith('backend/'));
  const codeChanged = files.some((f) => f.startsWith('backend/src/') || f === 'backend/package.json');
  const installErr = await installMain(files, io);
  if (installErr) {
    await rollback(`Cài thư viện lỗi:\n${tail(installErr)}`, []);
    await say(task, 'waiting', 'Cài thư viện mới bị lỗi nên Gừng đã quay về bản cũ. ' +
      `Gừng tìm cách sửa tiếp nhé ${address}?`, { stage: 'review' });
    return;
  }
  if (codeChanged) {
    // Kiểm tra kiểu trên repo thật trước khi khởi động lại (Node chỉ báo lỗi lúc chạy tới).
    const [trc, tout] = await run([join(nodeBin(), 'npx'), '--no-install', 'tsc'], {
      cwd: join(REPO, 'backend'), env: { ...process.env, PATH: `${nodeBin()}:${process.env.PATH ?? ''}` },
    });
    if (trc) {
      await rollback(`Kiểm tra kiểu lỗi:\n${tail(tout)}`, []);
      await say(task, 'waiting', 'Code mới kiểm tra bị lỗi nên Gừng chưa áp dụng, vẫn giữ bản cũ. ' +
        `Gừng tìm lỗi sửa tiếp nhé ${address}?`, { stage: 'review' });
      return;
    }
  }
  const restarted = backend ? SERVICES : [];
  if (restarted.length) {
    const since = new Date();
    await run(['systemctl', '--user', 'restart', ...restarted]);
    const bad = await health(since, restarted);
    if (bad) {
      await rollback(bad, restarted);
      const svc = bad.split(':')[0];
      const names: Record<string, string> = {
        'ginger-backend': 'máy chủ', 'ginger-agent': 'giọng nói', 'ginger-browser': 'trình duyệt', 'ginger-local': 'Coco',
      };
      await say(task, 'waiting', `Áp dụng xong thì phần ${names[svc] ?? svc} không chạy được nên Gừng đã quay về bản cũ. ` +
        `Gừng tìm lỗi sửa tiếp nhé ${address}?`, { stage: 'review' });
      return;
    }
  }
  const done = restarted.length ? 'Gừng đã áp dụng xong, mọi thứ chạy bình thường.' : 'Gừng đã gộp xong.';
  if (files.some((f) => f.startsWith('app/'))) {
    await say(task, 'waiting', `${done} Phần app cần đẩy bản cập nhật, Gừng đẩy luôn nhé?`, { stage: 'ota' });
  } else {
    await say(task, 'waiting', `${done} Gừng push lên GitHub luôn nhé?`, { stage: 'push' });
  }
  // Chính worker này cũng chạy code backend/src: nạp bản mới (trạng thái đã lưu ở trên).
  if (codeChanged) await run(['systemctl', '--user', 'restart', '--no-block', 'ginger-dev']);
}

function expoToken(): string {
  try {
    for (const line of readFileSync(join(HOME, '.zshrc'), 'utf8').split('\n')) {
      if (line.startsWith('export EXPO_TOKEN=')) return line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
    }
  } catch { /* không có .zshrc */ }
  return '';
}

async function ota(task: Row): Promise<void> {
  const env = {
    ...process.env, EXPO_TOKEN: expoToken(),
    PATH: `${nodeBin()}:${join(HOME, '.local/bin')}:/usr/local/bin:/usr/bin:/bin`,
  };
  const [rc, out] = await run(['bash', 'scripts/ota.sh', `Gừng: ${task.instruction.slice(0, 80)}`], {
    cwd: join(REPO, 'app'), env, timeoutSec: OTA_TIMEOUT_SEC,
  });
  let msg: string;
  if (rc === 0) {
    msg = 'Gừng đã đẩy bản cập nhật app, mở lại app hai lần là có.';
  } else if (out.includes('phải build lại')) {
    msg = 'Thay đổi này đụng phần native của app nên phải build lại, Gừng không đẩy qua mạng được.';
  } else {
    log.warn(`Việc ${task.id}: OTA lỗi:\n${tail(out)}`);
    msg = 'Đẩy bản cập nhật app bị lỗi, chi tiết Gừng ghi trong log.';
  }
  await say(task, 'waiting', `${msg} Gừng push lên GitHub luôn nhé?`, { stage: 'push' });
}

/** Giá trị trong hai file .env (dài từ 8 ký tự) để chặn push nếu lỡ lọt vào code. */
function secrets(): string[] {
  const vals: string[] = [];
  for (const f of [join(REPO, 'backend/.env'), join(REPO, 'app/.env')]) {
    let text: string;
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (line.includes('=') && !line.trimStart().startsWith('#')) {
        const v = line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
        if (v.length >= 8) vals.push(v);
      }
    }
  }
  return vals;
}

async function pushGithub(task: Row, address: string): Promise<void> {
  if (!existsSync(PUSH_DENY_FILE)) {
    await say(task, 'failed', 'Gừng chưa có danh sách thông tin riêng tư cần chặn nên không dám push.');
    return;
  }
  let [rc, out] = await git(['fetch', '-q', 'origin'], 60);
  if (rc) throw new Error(out);
  const commits = (await git(['rev-list', '--count', 'origin/main..main']))[1].trim();
  if (commits === '0') {
    await say(task, 'done', 'Trên GitHub đã có đủ rồi, không cần push nữa.');
    return;
  }
  // Chỉ quét nội dung + message, không quét tên/email tác giả (email GitHub noreply là bình thường).
  const [, diff] = await git(['log', '-p', '--format=%B', 'origin/main..main']);
  const patterns = readFileSync(PUSH_DENY_FILE, 'utf8').split('\n').map((p) => p.trim()).filter((p) => p && !p.startsWith('#'));
  const hit = patterns.findIndex((p) => new RegExp(p, 'i').test(diff));
  const secret = secrets().findIndex((v) => diff.includes(v));
  const home = diff.includes(HOME);
  if (hit >= 0 || secret >= 0 || home) {
    log.warn(`Việc ${task.id}: chặn push (mẫu ${hit}, secret ${secret}, đường dẫn nhà ${home})`);
    await say(task, 'failed', 'Gừng thấy trong thay đổi có thông tin riêng tư nên không push. ' +
      `${cap(address)} xem lại giúp Gừng nhé.`);
    return;
  }
  [rc, out] = await git(['push', '-q', 'origin', 'main'], 120);
  if (rc) {
    log.warn(`Việc ${task.id}: push lỗi:\n${tail(out)}`);
    await say(task, 'failed', 'Push lên GitHub bị lỗi, có thể trên GitHub có thay đổi mới. Chi tiết Gừng ghi trong log.');
    return;
  }
  const n = commits !== '1' ? `${commits} commit` : 'một commit';
  await say(task, 'done', `Gừng đã push ${n} lên GitHub rồi ${address}.`);
}

async function runStage(task: Row): Promise<void> {
  const address = await addressFor(task.user_id);
  log.info(`Việc ${task.id}: làm bước ${task.stage}`);
  if (task.stage === 'review') await apply(task, address);
  else if (task.stage === 'ota') await ota(task);
  else await pushGithub(task, address);
}

/** Xoá bản clone của việc đã xong (giữ việc còn chờ duyệt để sửa tiếp được). */
async function cleanup(): Promise<void> {
  const keep = new Set((await query(
    "SELECT id FROM dev_tasks WHERE status = ANY($1) AND stage = 'review'", [ACTIVE],
  )).map((r) => String(r.id).slice(0, 8)));
  for (const root of [WT_ROOT, IO_ROOT, OVL_ROOT]) {
    for (const name of readdirSync(root)) {
      if (keep.has(name)) continue;
      const d = join(root, name);
      // Thư mục work của overlay có quyền 000: mở quyền trước khi xoá (đi từ trên xuống).
      const openUp = (dir: string) => {
        try {
          chmodSync(dir, 0o700);
          for (const child of readdirSync(dir)) {
            const p = join(dir, child);
            if (statSync(p, { throwIfNoEntry: false })?.isDirectory()) openUp(p);
          }
        } catch { /* bỏ qua */ }
      };
      openUp(d);
      rmSync(d, { recursive: true, force: true });
      if (root === WT_ROOT) await git(['update-ref', '-d', `refs/gung/${name}`]); // ref lấy từ bundle lúc áp dụng
    }
  }
}

async function worker(): Promise<void> {
  await initDb();
  for (const d of [SB_HOME, WT_ROOT, IO_ROOT, OVL_ROOT]) mkdirSync(d, { recursive: true });
  const n = await execute(
    "UPDATE dev_tasks SET status = 'failed', finished_at = now(), " +
    "result = 'Gừng bị khởi động lại giữa chừng nên việc sửa code dừng lại rồi.' WHERE status = 'running'",
  );
  if (n) log.info(`Bỏ ${n} việc dở từ lần chạy trước`);
  await cleanup();
  await startProxy();
  log.info(`Worker sửa code sẵn sàng (repo ${REPO}, model ${settings.devModel})`);
  for (;;) {
    try {
      // RETURNING trả giá trị sau UPDATE nên lấy trạng thái cũ và lời dặn từ CTE.
      const task = await queryOne(
        'WITH q AS (SELECT id, status, pending_input FROM dev_tasks ' +
        "WHERE status IN ('queued', 'approved') ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) " +
        "UPDATE dev_tasks d SET status = 'running', pending_input = NULL FROM q WHERE d.id = q.id " +
        'RETURNING d.*, q.status AS prev, q.pending_input AS revise',
      );
      if (task) {
        try {
          if (task.prev === 'queued') await runClaude(task, task.revise);
          else await runStage(task);
        } catch (err) {
          if (err instanceof Cancelled) {
            log.info(`Việc ${task.id} đã bị huỷ`);
          } else {
            log.error(`Việc ${task.id} lỗi`, err);
            await say(task, 'failed', 'Phần sửa code của Gừng gặp trục trặc nên chưa làm xong việc này.');
          }
        }
        await cleanup();
      }
    } catch (err) {
      log.error('Lỗi vòng nhận việc', err);
    }
    await sleep(POLL_SEC * 1000);
  }
}

if (import.meta.main) await worker();

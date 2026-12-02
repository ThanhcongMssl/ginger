// Tiện ích chung: log, chờ, hết giờ, hàng đợi, giờ Việt Nam.

export const TZ = 'Asia/Ho_Chi_Minh';

type Level = 'INFO' | 'WARNING' | 'ERROR';

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

/** Log một dòng `LEVEL:tên:nội dung` (giống logging của Python), journalctl tự gắn giờ. */
export function logger(name: string): Logger {
  const out = (level: Level, msg: string) => {
    const line = `${level}:${name}:${msg}`;
    if (level === 'INFO') console.log(line);
    else console.error(line);
  };
  return {
    info: (msg) => out('INFO', msg),
    warn: (msg) => out('WARNING', msg),
    error: (msg, err) => out('ERROR', err === undefined ? msg : `${msg}\n${errText(err)}`),
  };
}

export function errText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class TimeoutError extends Error {
  constructor(message = 'Hết giờ') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/** Chạy `fn` tối đa `ms`. Hết giờ thì báo cho `fn` qua signal (để dừng gọi API, đóng kết nối) và ném TimeoutError. */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new TimeoutError();
      ctrl.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(ctrl.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Chạy nền, không chờ; lỗi thì ghi log thay vì làm chết process. */
export function spawn(p: Promise<unknown>, log?: Logger): void {
  p.catch((err) => (log ?? logger('tro-ly')).error('Lỗi việc chạy nền', err));
}

/** Hàng đợi một người nhận (như asyncio.Queue): `get` chờ tới khi có giá trị hoặc hết giờ. */
export class Inbox<T> {
  private items: T[] = [];
  private waiters: ((v: T) => void)[] = [];

  put(item: T): void {
    const w = this.waiters.shift();
    if (w) w(item);
    else this.items.push(item);
  }

  get(timeoutMs: number): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift() as T);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new TimeoutError());
      }, timeoutMs);
      const waiter = (v: T) => {
        clearTimeout(timer);
        resolve(v);
      };
      this.waiters.push(waiter);
    });
  }
}

/** Semaphore cấp lượt theo thứ tự chờ (câu đầu tiên luôn được làm trước). */
export class Semaphore {
  private free: number;
  private queue: (() => void)[] = [];

  constructor(n: number) {
    this.free = n;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/** Các phần ngày giờ theo giờ Việt Nam. */
function vnParts(d: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { y: get('year'), m: get('month'), d: get('day'), hh: get('hour'), mm: get('minute'), wd: get('weekday') };
}

/** "dd/mm/yyyy" theo giờ Việt Nam. */
export function vnDate(d: Date): string {
  const p = vnParts(d);
  return `${p.d}/${p.m}/${p.y}`;
}

/** "HH:MM dd/mm/yyyy" theo giờ Việt Nam. */
export function vnDateTime(d: Date): string {
  const p = vnParts(d);
  return `${p.hh}:${p.mm} ${p.d}/${p.m}/${p.y}`;
}

const WEEKDAYS: Record<string, string> = {
  Mon: 'Thứ Hai', Tue: 'Thứ Ba', Wed: 'Thứ Tư', Thu: 'Thứ Năm', Fri: 'Thứ Sáu', Sat: 'Thứ Bảy', Sun: 'Chủ Nhật',
};

/** "14:05, Thứ Ba 02/12/2026" theo giờ Việt Nam. */
export function vnNow(): string {
  const p = vnParts(new Date());
  return `${p.hh}:${p.mm}, ${WEEKDAYS[p.wd]} ${p.d}/${p.m}/${p.y}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UUID dạng chuẩn chữ thường, sai định dạng thì null. */
export function parseUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/^urn:uuid:/i, '').replace(/^\{|\}$/g, '');
  const hex = s.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
  const out = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toLowerCase();
  return UUID_RE.test(out) ? out : null;
}

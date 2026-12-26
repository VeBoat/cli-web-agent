/** 共享 HTTP 小工具：带超时/取消的 fetch、HTML 实体与标签清理。 */

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

export interface RequestTextOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | URLSearchParams;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  redirect?: 'follow' | 'manual' | 'error';
}

export interface TextResponse {
  status: number;
  ok: boolean;
  text: string;
  headers: Headers;
  url: string;
}

export function makeAbortError(message = '已中断'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

/** 组合外部 signal 与超时；返回的 cleanup 必须调用。 */
export function linkedAbort(timeoutMs: number, external?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const error = new Error(`请求超时（${timeoutMs}ms）`);
    error.name = 'TimeoutError';
    controller.abort(error);
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  let onAbort: (() => void) | undefined;
  if (external) {
    if (external.aborted) controller.abort(external.reason ?? makeAbortError());
    else {
      onAbort = () => controller.abort(external.reason ?? makeAbortError());
      external.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    controller,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (external && onAbort) external.removeEventListener('abort', onAbort);
    },
  };
}

export async function requestText(url: string, opts: RequestTextOptions = {}): Promise<TextResponse> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const { controller, cleanup, timedOut } = linkedAbort(opts.timeoutMs ?? 10_000, opts.signal);
  try {
    const response = await fetchImpl(url, {
      method: opts.method ?? 'GET',
      headers: { ...DEFAULT_HEADERS, ...(opts.headers ?? {}) },
      body: opts.body as any,
      redirect: opts.redirect ?? 'follow',
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, ok: response.ok, text, headers: response.headers, url: response.url || url };
  } catch (error) {
    if (timedOut()) {
      const timeoutError = new Error(`请求超时（${opts.timeoutMs ?? 10_000}ms）`);
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : makeAbortError();
    throw error;
  } finally {
    cleanup();
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·',
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, entity: string) => {
    if (entity[0] === '#') {
      const codePoint = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        try { return String.fromCodePoint(codePoint); } catch { return whole; }
      }
      return whole;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

export function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function unescapeCdata(input: string): string {
  const match = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(input);
  return match ? match[1] : input;
}

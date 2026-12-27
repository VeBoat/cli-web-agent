/**
 * core/llm.ts —— 模型适配器 seam。
 *
 * dsh 把「消息与流式词汇表 + 适配器」抽成 ctx.llm：换一个 adapter，整个产品接入的模型就换了。
 * 这里用原生 fetch 直连 OpenAI 兼容协议（DeepSeek 官方 / vLLM / one-api / 任意反代），
 * 不依赖 openai SDK，减少安装体积与版本冲突。
 *
 * 统一流式词汇：
 *   { type: 'text' | 'reasoning' | 'tool_call' | 'usage' | 'finish' }
 *
 * 另外处理两个真实世界的脏活：
 *   1. DeepSeek 等推理模型会流式输出 reasoning_content —— 单独作为 reasoning chunk，不混进正文；
 *   2. 某些网关把工具调用当正文文本吐出来（<||DSML|| invoke name="web_search">…），
 *      适配器层统一还原成标准 tool_call chunk，上层无感。
 */

import { appendFileSync } from 'node:fs';

/**
 * 网关取证：设置 BENCH_LLM_TRACE=1 后，把每次模型请求/响应摘要逐行写入 JSONL
 * （文件路径可用 BENCH_LLM_TRACE_FILE 指定，默认 /tmp/cwa-llm-trace.jsonl）。
 * 只记录消息文本前 600 字与工具调用信息，不记录 API Key，不落盘 base64 图片。
 */
export function traceLlmWire(entry: Record<string, unknown>): void {
  if (!process.env.BENCH_LLM_TRACE) return;
  try {
    appendFileSync(process.env.BENCH_LLM_TRACE_FILE || '/tmp/cwa-llm-trace.jsonl', JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch {
    // 取证失败不影响主流程
  }
}

function wireMessagePreview(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const content: any = (message as any).content;
    if (typeof content === 'string') {
      return { role: message.role, text: content.slice(0, 600), chars: content.length };
    }
    if (Array.isArray(content)) {
      const text = content.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join(' ').slice(0, 600);
      const images = content.filter((block) => block?.type === 'image_url').length;
      return { role: message.role, text, images, chars: text.length };
    }
    return { role: message.role, text: '', chars: 0 };
  });
}

export interface ToolCallWire {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCallWire[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

export interface LLMRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[] | null;
  temperature?: number;
  maxTokens?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  signal?: AbortSignal;
}

export type StreamChunk =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; args?: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'finish'; reason: string };

export interface UsagePair {
  promptTokens: number;
  completionTokens: number;
}

export interface LLMAdapter {
  readonly model: string;
  stream(req: LLMRequest): AsyncIterable<StreamChunk>;
  complete(
    messages: ChatMessage[],
    opts?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      tools?: ToolSchema[] | null;
      toolChoice?: 'auto' | 'none' | 'required';
    },
  ): Promise<{ text: string; usage?: UsagePair; toolCalls?: ToolCallWire[]; finishReason?: string | null }>;
  /** 可选：列出可用模型（OpenAI 兼容 /models），诊断用 */
  listModels?(): Promise<string[]>;
}

export class LLMError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  constructor(message: string, opts: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'LLMError';
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
  }
}

/** 把各种写法的 base URL 归一成可拼 /chat/completions 的形式。 */
export function normalizeBaseUrl(input: string): string {
  let base = (input || '').trim().replace(/\/+$/, '');
  base = base.replace(/\/chat\/completions$/i, '');
  if (!base) base = 'https://api.deepseek.com';
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  return base;
}

// ───────────────────────────── DSML 文本工具调用还原 ─────────────────────────────

const DSML_CLOSE = /<\/\|+\s*DSML\s*\|+/gi;
const DSML_OPEN = /<\|+\s*DSML\s*\|+/gi;
const ATTR_NAME = /name\s*=\s*"([^"]+)"/i;
const LEFTOVER_TYPE = /^\s*string\s*=\s*"(?:true|false)"\s*>/i;

function coerceValue(value: string): unknown {
  const v = value.trim();
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return Number.parseFloat(v);
  return v;
}

/** 把文本形态的调用解析成 [{name, args}]，解析不出返回 []。 */
export function parseDsml(text: string): Array<{ name: string; args: Record<string, unknown> }> {
  if (!/DSML/i.test(text)) return [];
  const tmp = text.replace(DSML_CLOSE, '\x01').replace(DSML_OPEN, '\x00');
  const pieces = tmp.split(/([\x00\x01])/);

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let current: { name: string; args: Record<string, unknown> } | undefined;

  for (let i = 1; i < pieces.length - 1; i += 2) {
    const sep = pieces[i];
    const body = pieces[i + 1] ?? '';
    const gt = body.indexOf('>');
    if (gt < 0) continue;
    const head = body.slice(0, gt).trim();
    const tail = body.slice(gt + 1);
    if (!head) continue;
    const low = head.toLowerCase();
    if (low.startsWith('invoke')) {
      const match = ATTR_NAME.exec(head);
      if (sep === '\x00' && match) {
        current = { name: match[1], args: {} };
        calls.push(current);
      } else {
        current = undefined;
      }
    } else if (low.startsWith('parameter') && current) {
      const match = ATTR_NAME.exec(head);
      if (!match) continue;
      let value = tail;
      // 模型有时把类型标注也写进正文：string="false">4000
      for (let guard = 0; guard < 3; guard++) {
        const stripped = value.replace(LEFTOVER_TYPE, '');
        if (stripped === value) break;
        value = stripped;
      }
      current.args[match[1]] = coerceValue(value);
    }
  }
  return calls.filter((call) => call.name);
}

// ───────────────────────────── 工具函数 ─────────────────────────────

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : '已中断');
  err.name = 'AbortError';
  return err;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface OpenAIAdapterOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatAdapter implements LLMAdapter {
  readonly baseUrl: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAIAdapterOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.apiKey = opts.apiKey ?? '';
    this.model = opts.model;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  get chatEndpoint(): string {
    return `${this.baseUrl}/chat/completions`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      // 平台临时代理会检查模型请求体/响应；显式要求未压缩 JSON，避免 gzip 导致校验失败
      'Accept-Encoding': 'identity',
      'User-Agent': 'cli-web-agent/2.0',
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  /** 组合「外部取消」与「超时」的 AbortController。 */
  private linkedController(signal?: AbortSignal): { controller: AbortController; cleanup: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const error = new Error(`LLM 请求超时（${this.timeoutMs}ms）`);
      error.name = 'TimeoutError';
      controller.abort(error);
    }, this.timeoutMs);
    // 不让超时定时器拖住进程退出；请求结束后由 cleanup 清理
    timer.unref?.();
    const onAbort = () => controller.abort(abortError(signal));
    if (signal) {
      if (signal.aborted) controller.abort(abortError(signal));
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    return { controller, cleanup };
  }

  private async requestInit(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    if (!this.apiKey) {
      throw new LLMError('缺少 LLM_API_KEY：请在 .env 里填写（DeepSeek 官方 https://platform.deepseek.com 申请）');
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const { controller, cleanup } = this.linkedController(signal);
      try {
        const response = await this.fetchImpl(this.chatEndpoint, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (response.ok) {
          // 不 cleanup：超时定时器与外部取消继续覆盖整个流式响应体，流结束后由 GC 回收（timer 已 unref）
          return response;
        }
        const text = await response.text().catch(() => '');
        const retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
        const detail = text.replace(/\s+/g, ' ').slice(0, 300);
        const error = new LLMError(`模型接口返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`, {
          status: response.status,
          retryable,
        });
        cleanup();
        if (!retryable || attempt === this.maxRetries) throw error;
        lastError = error;
      } catch (error) {
        // 外部 signal 已取消（调用方整体超时/看门狗）时立刻放弃，不消耗重试次数
        if (signal?.aborted) {
          cleanup();
          throw abortError(signal);
        }
        if (isAbortError(error) || (error instanceof LLMError && !error.retryable)) {
          cleanup();
          throw error;
        }
        if (error instanceof LLMError && attempt === this.maxRetries) {
          cleanup();
          throw error;
        }
        lastError = error;
        cleanup();
        if (attempt === this.maxRetries) {
          if (error instanceof LLMError) throw error;
          throw new LLMError(`请求模型失败：${error instanceof Error ? error.message : String(error)}`, { retryable: true });
        }
      }
      // 指数退避后重试
      try {
        await sleep(400 * 2 ** attempt, signal);
      } catch (error) {
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new LLMError(String(lastError));
  }

  private buildBody(req: LLMRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model || this.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.3,
      stream,
    };
    if (stream) body.stream_options = { include_usage: true };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      body.tool_choice = req.toolChoice ?? 'auto';
    }
    return body;
  }

  async *stream(req: LLMRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const body = this.buildBody(req, true);
    const response = await this.requestInit(body, req.signal);
    if (!response.body) throw new LLMError('模型接口没有返回响应体');

    const recoveryEnabled = Boolean(req.tools && req.tools.length > 0);
    let pendingText = '';
    let capturedText = '';
    let armed = false;
    let structuredToolCalls = false;
    let finishReason: string | undefined;

    const emitPlainText = (piece: string): StreamChunk[] => {
      if (!piece) return [];
      if (!recoveryEnabled) return [{ type: 'text', text: piece }];
      if (armed) {
        capturedText += piece;
        return [];
      }
      pendingText += piece;
      const cut = pendingText.indexOf('<|');
      if (cut < 0) {
        const out: StreamChunk[] = [{ type: 'text', text: pendingText }];
        pendingText = '';
        return out;
      }
      const out: StreamChunk[] = [];
      if (cut > 0) out.push({ type: 'text', text: pendingText.slice(0, cut) });
      capturedText = pendingText.slice(cut);
      pendingText = '';
      armed = true;
      return out;
    };

    const decoder = new TextDecoder('utf-8');
    const reader = response.body.getReader();
    let buffer = '';
    let done = false;

    try {
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const rawLine = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const line = rawLine.replace(/\r$/, '');
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            done = true;
            break;
          }
          let json: any;
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }
          if (json.usage) {
            yield {
              type: 'usage',
              promptTokens: Number(json.usage.prompt_tokens ?? 0),
              completionTokens: Number(json.usage.completion_tokens ?? 0),
            };
          }
          const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
          if (!choice) continue;
          const delta = choice.delta ?? {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            yield { type: 'reasoning', text: delta.reasoning_content };
          } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
            yield { type: 'reasoning', text: delta.reasoning };
          }
          if (typeof delta.content === 'string' && delta.content) {
            for (const chunk of emitPlainText(delta.content)) yield chunk;
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              structuredToolCalls = true;
              yield {
                type: 'tool_call',
                index: typeof tc.index === 'number' ? tc.index : 0,
                id: typeof tc.id === 'string' ? tc.id : undefined,
                name: typeof tc.function?.name === 'string' ? tc.function.name : undefined,
                args: typeof tc.function?.arguments === 'string' ? tc.function.arguments : undefined,
              };
            }
          }
          if (choice.finish_reason) finishReason = String(choice.finish_reason);
        }
      }
    } catch (error) {
      if (isAbortError(error) || req.signal?.aborted) throw abortError(req.signal);
      if (error instanceof LLMError) throw error;
      throw new LLMError(`读取模型流式响应失败：${error instanceof Error ? error.message : String(error)}`, { retryable: true });
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }

    // 把流末尾截下来的内容定性
    const tail = capturedText + pendingText;
    if (tail) {
      if (recoveryEnabled && !structuredToolCalls && /DSML/i.test(tail)) {
        const calls = parseDsml(tail);
        if (calls.length > 0) {
          for (let index = 0; index < calls.length; index++) {
            yield {
              type: 'tool_call',
              index,
              id: `dsml_${index}`,
              name: calls[index].name,
              args: JSON.stringify(calls[index].args),
            };
          }
        } else {
          yield { type: 'text', text: tail };
        }
      } else {
        yield { type: 'text', text: tail };
      }
    }

    if (finishReason) yield { type: 'finish', reason: finishReason };
  }

  async complete(
    messages: ChatMessage[],
    opts: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      tools?: ToolSchema[] | null;
      toolChoice?: 'auto' | 'none' | 'required';
    } = {},
  ): Promise<{ text: string; usage?: UsagePair; toolCalls?: ToolCallWire[]; finishReason?: string | null }> {
    const body = this.buildBody(
      {
        model: opts.model ?? this.model,
        messages,
        temperature: opts.temperature ?? 0.2,
        maxTokens: opts.maxTokens ?? 800,
        tools: opts.tools,
        toolChoice: opts.toolChoice,
      },
      false,
    );
    const traceRequest = {
      model: String((body as any).model ?? this.model),
      messages: wireMessagePreview(messages),
      temperature: (body as any).temperature ?? null,
      maxTokens: opts.maxTokens ?? 800,
      toolNames: Array.isArray(opts.tools) ? (opts.tools as any[]).map((tool) => tool?.function?.name).filter(Boolean) : [],
      toolChoice: opts.toolChoice ?? null,
    };
    const traceStarted = Date.now();
    let response: Response;
    try {
      response = await this.requestInit(body, opts.signal);
    } catch (error) {
      traceLlmWire({ kind: 'complete', request: traceRequest, elapsedMs: Date.now() - traceStarted, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    let json: any;
    try {
      json = await response.json();
    } catch (error) {
      traceLlmWire({ kind: 'complete', request: traceRequest, elapsedMs: Date.now() - traceStarted, status: response.status, error: 'non-json response' });
      throw new LLMError(`模型接口返回非 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    const message = json?.choices?.[0]?.message ?? {};
    let text = typeof message.content === 'string' ? message.content : '';
    let toolCalls: ToolCallWire[] | undefined;
    if (Array.isArray(message.tool_calls)) {
      const parsed: ToolCallWire[] = [];
      for (const item of message.tool_calls) {
        const fn = item?.function ?? {};
        if (typeof fn.name !== 'string' || !fn.name) continue;
        parsed.push({
          id: typeof item.id === 'string' && item.id ? item.id : `call_${parsed.length}`,
          type: 'function',
          function: { name: fn.name, arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) },
        });
      }
      if (parsed.length > 0) toolCalls = parsed;
    }
    // 兼容把工具调用写进正文 DSML 的模型
    if (!toolCalls && opts.tools && opts.tools.length > 0 && /DSML/i.test(text)) {
      const dsml = parseDsml(text);
      if (dsml.length > 0) {
        toolCalls = dsml.map((call, index) => ({
          id: `dsml_${index}`,
          type: 'function' as const,
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }));
        text = '';
      }
    }
    const usage = json?.usage
      ? { promptTokens: Number(json.usage.prompt_tokens ?? 0), completionTokens: Number(json.usage.completion_tokens ?? 0) }
      : undefined;
    const finishReason = json?.choices?.[0]?.finish_reason;
    traceLlmWire({
      kind: 'complete',
      request: traceRequest,
      elapsedMs: Date.now() - traceStarted,
      status: response.status,
      response: {
        finishReason: finishReason ?? null,
        text: text.slice(0, 300),
        textChars: text.length,
        toolCalls: (toolCalls ?? []).map((call) => ({ name: call.function.name, arguments: call.function.arguments.slice(0, 300) })),
      },
    });
    return { text, usage, toolCalls, finishReason: finishReason ?? null };
  }

  /** 查询 /models（doctor 用）。 */
  async listModels(): Promise<string[]> {
    if (!this.apiKey) throw new LLMError('缺少 LLM_API_KEY');
    const { controller, cleanup } = this.linkedController();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/models`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!response.ok) throw new LLMError(`GET /models 返回 HTTP ${response.status}`);
      const json = (await response.json()) as { data?: Array<{ id?: string }> };
      return (json.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
    } finally {
      cleanup();
    }
  }
}

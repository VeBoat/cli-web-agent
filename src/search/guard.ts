/**
 * search/guard.ts —— 搜索引擎的「礼貌访问」与熔断：
 *   - pace(): 同一引擎两次请求之间保持最小间隔，避免短时间突发请求触发验证码/封禁；
 *   - coolDown()/coolingDown(): 某引擎被验证码/风控拦截后写入熔断状态（文件持久化，
 *     跨 bench 子进程生效），在冷却期内直接跳过该引擎，改用其它引擎或站点适配器。
 */
import fs from 'node:fs';
import path from 'node:path';

import { PROJECT_ROOT } from '../paths.js';

interface BreakerEntry {
  until: number;
  reason?: string;
}

type BreakerState = Record<string, BreakerEntry>;

const lastRequestAt = new Map<string, number>();

function stateFile(): string {
  return process.env.BENCH_SEARCH_STATE || path.join(PROJECT_ROOT, '.bench-search-state.json');
}

function readState(): BreakerState {
  try {
    const raw = fs.readFileSync(stateFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as BreakerState : {};
  } catch {
    return {};
  }
}

function writeState(state: BreakerState): void {
  try {
    const file = stateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state), 'utf8');
  } catch {
    // 状态写不进去不影响搜索本身
  }
}

/** 同引擎两次请求的最小间隔（毫秒）；避免并发突发把引擎打到验证码。 */
export async function pace(name: string, minGapMs: number, signal?: AbortSignal): Promise<void> {
  if (minGapMs <= 0) return;
  const now = Date.now();
  const prev = lastRequestAt.get(name) ?? 0;
  const wait = Math.min(5000, Math.max(0, prev + minGapMs - now));
  lastRequestAt.set(name, now + wait);
  if (wait <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, wait);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function coolingDown(name: string): boolean {
  const entry = readState()[name];
  return Boolean(entry && entry.until > Date.now());
}

/** 标记引擎进入冷却期（被验证码/反爬拦截时调用）。 */
export function coolDown(name: string, ms: number, reason = ''): void {
  const state = readState();
  const until = Date.now() + Math.max(1000, ms);
  const prev = state[name];
  if (prev && prev.until > until) return;
  state[name] = { until, reason };
  writeState(state);
}

/** 引擎明显恢复（正常返回结果）时清除旧熔断记录。 */
export function clearCoolDown(name: string): void {
  const state = readState();
  if (!(name in state)) return;
  delete state[name];
  writeState(state);
}

/** 判断响应是否像验证码/风控拦截页。 */
export function looksBlocked(html: string, url = ''): boolean {
  const sample = String(html ?? '').slice(0, 6000);
  if (/wappass\.baidu\.com|百度安全验证|安全验证码|请输入验证码|qcaptcha|antispider|captcha\/|_____tmd_____|x5secdata|访问异常页面|您的访问过于频繁|访问频繁|请完成安全验证|人机验证/i.test(url + ' ' + sample)) return true;
  if (/<title>\s*(?:安全验证|验证码|搜狗搜索|百度安全验证|Verification)/i.test(sample)) return true;
  return false;
}

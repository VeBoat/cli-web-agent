/**
 * tui/render.ts —— 终端渲染：颜色、spinner、把 Agent 事件翻译成可读输出。
 * 尽量零依赖：只用 ANSI 转义序列与 readline；非 TTY / NO_COLOR 时自动退化为纯文本。
 */

export interface Theme {
  enabled: boolean;
  reset: string;
  bold: (text: string) => string;
  dim: (text: string) => string;
  gray: (text: string) => string;
  cyan: (text: string) => string;
  green: (text: string) => string;
  red: (text: string) => string;
  yellow: (text: string) => string;
  magenta: (text: string) => string;
  blue: (text: string) => string;
}

export function createTheme(stream: { isTTY?: boolean } = process.stdout): Theme {
  const enabled = Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
  const wrap = (open: number, close: number) => (text: string) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text);
  return {
    enabled,
    reset: enabled ? '\x1b[0m' : '',
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    gray: wrap(90, 39),
    cyan: wrap(36, 39),
    green: wrap(32, 39),
    red: wrap(31, 39),
    yellow: wrap(33, 39),
    magenta: wrap(35, 39),
    blue: wrap(34, 39),
  };
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function firstLine(text: string): string {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function clip(text: string, max: number): string {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim();
  return single.length <= max ? single : `${single.slice(0, Math.max(1, max - 1))}…`;
}

export interface StreamChunkLike {
  type: string;
  text?: string;
}

export interface ToolCallLike {
  id: string;
  name: string;
  args: Record<string, any>;
}

export interface ToolResultLike {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
  meta?: Record<string, any>;
}

/**
 * 把一轮 turn 里的事件渲染到终端：
 *   - spinner 显示当前阶段（请求模型 / 执行工具）
 *   - 正文流式输出，每个 step 前加「助手 ›」
 *   - 思考内容默认折叠成字数，可用 /think 展开
 *   - 工具调用与结果各占一行
 */
export class TurnRenderer {
  private spinnerTimer?: NodeJS.Timeout;
  private spinnerActive = false;
  private spinnerLabel = '';
  private spinnerIndex = 0;

  /** 当前有未换行的输出 */
  private lineOpen = false;
  /** 思考块已打开（需要 reset + 换行） */
  private reasoningOpen = false;
  /** 当前 step 已经打印过「助手 ›」 */
  private textOpen = false;
  private reasoningChars = 0;
  toolCount = 0;
  private stepCount = 0;

  constructor(
    private readonly out: NodeJS.WriteStream | { write(chunk: string): boolean },
    private readonly t: Theme,
    private readonly showReasoning: () => boolean = () => false,
  ) {}

  resetCounters(): void {
    this.toolCount = 0;
    this.stepCount = 0;
  }

  private raw(text: string): void {
    this.out.write(text);
  }

  private newline(): void {
    this.raw('\n');
    this.lineOpen = false;
  }

  private ensureNewline(): void {
    if (this.lineOpen) this.newline();
  }

  private closeReasoning(): void {
    if (!this.reasoningOpen) return;
    this.raw(`${this.t.reset}\n`);
    this.reasoningOpen = false;
    this.lineOpen = false;
  }

  startSpinner(label: string): void {
    this.spinnerLabel = label;
    if (!this.t.enabled) return;
    if (this.spinnerActive) return;
    this.spinnerActive = true;
    this.spinnerIndex = 0;
    const tick = () => {
      if (!this.spinnerActive) return;
      const frame = SPINNER_FRAMES[this.spinnerIndex++ % SPINNER_FRAMES.length];
      this.raw(`\r\x1b[K${this.t.gray(`${frame} ${this.spinnerLabel}`)}`);
    };
    tick();
    this.spinnerTimer = setInterval(tick, 90);
    this.spinnerTimer.unref?.();
  }

  updateSpinner(label: string): void {
    this.spinnerLabel = label;
  }

  stopSpinner(): void {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = undefined;
    if (this.spinnerActive) {
      this.spinnerActive = false;
      this.raw('\r\x1b[K');
    }
  }

  /** step/start：新一轮模型请求开始 */
  onStep(step: number, last: boolean): void {
    this.stopSpinner();
    this.closeReasoning();
    this.ensureNewline();
    this.textOpen = false;
    this.stepCount = Math.max(this.stepCount, step + 1);
    this.startSpinner(`第 ${step + 1} 步${last ? '（最后一步）' : ''} · 正在请求模型…`);
  }

  onStream(chunk: StreamChunkLike): void {
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.type === 'reasoning') {
      const text = String(chunk.text ?? '');
      this.reasoningChars += text.length;
      if (this.showReasoning()) {
        this.stopSpinner();
        if (!this.reasoningOpen) {
          this.ensureNewline();
          this.raw(this.t.dim('  ↳ 思考：'));
          this.reasoningOpen = true;
        }
        this.raw(this.t.dim(text));
        this.lineOpen = !text.endsWith('\n');
      } else if (this.spinnerActive) {
        this.spinnerLabel = `正在思考…（已思考 ${this.reasoningChars} 字）`;
      }
      return;
    }
    if (chunk.type === 'text') {
      const text = String(chunk.text ?? '');
      if (!text) return;
      this.stopSpinner();
      this.closeReasoning();
      if (!this.textOpen) {
        this.ensureNewline();
        this.raw(this.t.cyan('助手 › '));
        this.textOpen = true;
      }
      this.raw(text);
      this.lineOpen = !text.endsWith('\n');
      return;
    }
    if (chunk.type === 'end') {
      this.stopSpinner();
      this.closeReasoning();
      this.ensureNewline();
      this.textOpen = false;
    }
  }

  onToolCall(call: ToolCallLike): void {
    this.stopSpinner();
    this.closeReasoning();
    this.ensureNewline();
    this.toolCount += 1;
    let args = '';
    try {
      args = JSON.stringify(call.args ?? {});
    } catch {
      args = String(call.args ?? '');
    }
    this.raw(`  ${this.t.magenta(`⚙ ${call.name}`)} ${this.t.dim(clip(args, 110))}\n`);
    this.startSpinner(`正在执行 ${call.name}…`);
  }

  onToolResult(result: ToolResultLike): void {
    this.stopSpinner();
    this.closeReasoning();
    this.ensureNewline();
    const ms = Number(result.meta?.ms ?? 0);
    const summary = firstLine(result.content);
    const status = result.isError ? '失败' : '完成';
    const meta = `${status}${ms > 0 ? ` · ${ms}ms` : ''}${summary ? ` · ${clip(summary, 96)}` : ''}`;
    const name = this.t[result.isError ? 'red' : 'green'](`↳ ${result.name}`);
    this.raw(`  ${name} ${this.t.dim(meta)}\n`);
  }

  /** 一轮结束时收尾（不打印统计，由调用方决定） */
  finishTurn(): void {
    this.stopSpinner();
    this.closeReasoning();
    this.ensureNewline();
    this.textOpen = false;
  }

  /** 丢弃当前正在显示的 spinner（例如出错时） */
  dispose(): void {
    this.stopSpinner();
  }
}

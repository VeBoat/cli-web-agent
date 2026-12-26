/**
 * utils/calc.ts —— 安全算术求值器（不使用 eval / Function）。
 * 支持 + - * / % ^、括号、一元负号，以及 sqrt/abs/round/floor/ceil/ln/log/log2/exp/sin/cos/tan/min/max/pow 等函数。
 */
const FUNCTIONS = {
    sqrt: (x) => Math.sqrt(x),
    cbrt: (x) => Math.cbrt(x),
    abs: (x) => Math.abs(x),
    round: (x, digits = 0) => {
        const factor = 10 ** Math.trunc(digits);
        return Math.round(x * factor) / factor;
    },
    floor: (x) => Math.floor(x),
    ceil: (x) => Math.ceil(x),
    ln: (x) => Math.log(x),
    log: (x, base = 10) => Math.log(x) / Math.log(base),
    log2: (x) => Math.log2(x),
    log10: (x) => Math.log10(x),
    exp: (x) => Math.exp(x),
    sin: (x) => Math.sin(x),
    cos: (x) => Math.cos(x),
    tan: (x) => Math.tan(x),
    asin: (x) => Math.asin(x),
    acos: (x) => Math.acos(x),
    atan: (x) => Math.atan(x),
    sign: (x) => Math.sign(x),
    min: (...args) => Math.min(...args),
    max: (...args) => Math.max(...args),
    pow: (x, y) => x ** y,
};
const CONSTANTS = {
    pi: Math.PI,
    e: Math.E,
    tau: Math.PI * 2,
};
function normalizeExpression(input) {
    return String(input ?? '')
        .replace(/[×✕✖]/g, '*')
        .replace(/[÷／]/g, '/')
        .replace(/[−–—]/g, '-')
        .replace(/[＋]/g, '+')
        .replace(/[－]/g, '-')
        .replace(/[（]/g, '(')
        .replace(/[）]/g, ')')
        .replace(/[，]/g, ',')
        .replace(/[％]/g, '%')
        .replace(/[＾]/g, '^')
        .replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1')
        .replace(/[π]/g, 'pi')
        .trim();
}
function tokenize(source) {
    const tokens = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (/[0-9.]/.test(ch)) {
            const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
            if (!match)
                throw new Error(`无法识别的数字（位置 ${i}）`);
            tokens.push({ type: 'number', value: match[0], pos: i });
            i += match[0].length;
            continue;
        }
        if (/[a-zA-Z_]/.test(ch)) {
            const match = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(source.slice(i));
            tokens.push({ type: 'ident', value: match[0].toLowerCase(), pos: i });
            i += match[0].length;
            continue;
        }
        if ('+-*/%^'.includes(ch)) {
            tokens.push({ type: 'op', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === '(') {
            tokens.push({ type: 'lparen', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === ')') {
            tokens.push({ type: 'rparen', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === ',') {
            tokens.push({ type: 'comma', value: ch, pos: i });
            i++;
            continue;
        }
        throw new Error(`表达式中出现不支持的字符 "${ch}"（位置 ${i}）`);
    }
    return tokens;
}
export function evaluateExpression(expression) {
    const source = normalizeExpression(expression);
    if (!source)
        throw new Error('表达式为空');
    const tokens = tokenize(source);
    let index = 0;
    const peek = () => tokens[index];
    const next = () => {
        const token = tokens[index];
        if (!token)
            throw new Error('表达式不完整');
        index++;
        return token;
    };
    const isOp = (token, ...ops) => Boolean(token && token.type === 'op' && ops.includes(token.value));
    const parseExpression = () => {
        let left = parseTerm();
        while (isOp(peek(), '+', '-')) {
            const op = next().value;
            const right = parseTerm();
            left = op === '+' ? left + right : left - right;
        }
        return left;
    };
    const parseTerm = () => {
        let left = parseUnary();
        while (true) {
            const token = peek();
            if (isOp(token, '*', '/', '%')) {
                const op = next().value;
                const right = parseUnary();
                if ((op === '/' || op === '%') && right === 0)
                    throw new Error('除数不能为 0');
                left = op === '*' ? left * right : op === '/' ? left / right : left % right;
            }
            else if (token && token.type === 'number') {
                // 隐式乘法：2pi / 3(4+5)
                const right = parseUnary();
                left = left * right;
            }
            else {
                break;
            }
        }
        return left;
    };
    const parseUnary = () => {
        if (isOp(peek(), '+', '-')) {
            const op = next().value;
            const value = parseUnary();
            return op === '-' ? -value : value;
        }
        return parsePower();
    };
    const parsePower = () => {
        const base = parsePrimary();
        if (isOp(peek(), '^')) {
            next();
            const exponent = parseUnary(); // 右结合：2^3^2 = 2^(3^2)
            return base ** exponent;
        }
        return base;
    };
    const parsePrimary = () => {
        const token = peek();
        if (!token)
            throw new Error('表达式不完整');
        if (token.type === 'number') {
            next();
            const value = Number(token.value);
            if (!Number.isFinite(value))
                throw new Error(`无效数字 ${token.value}`);
            return value;
        }
        if (token.type === 'ident') {
            next();
            const name = token.value;
            if (peek()?.type === 'lparen') {
                next();
                const args = [];
                if (peek()?.type !== 'rparen') {
                    while (true) {
                        args.push(parseExpression());
                        if (peek()?.type === 'comma') {
                            next();
                            continue;
                        }
                        break;
                    }
                }
                if (peek()?.type !== 'rparen')
                    throw new Error(`函数 ${name} 缺少右括号`);
                next();
                const fn = FUNCTIONS[name];
                if (!fn)
                    throw new Error(`不支持的函数 ${name}`);
                return fn(...args);
            }
            if (name in CONSTANTS)
                return CONSTANTS[name];
            throw new Error(`未知标识符 ${name}`);
        }
        if (token.type === 'lparen') {
            next();
            const value = parseExpression();
            if (peek()?.type !== 'rparen')
                throw new Error('缺少右括号');
            next();
            return value;
        }
        throw new Error(`意外的符号 "${token.value}"（位置 ${token.pos}）`);
    };
    const result = parseExpression();
    if (index < tokens.length) {
        throw new Error(`表达式末尾有多余内容 "${tokens[index].value}"`);
    }
    if (!Number.isFinite(result))
        throw new Error('计算结果不是有限数字');
    return result;
}
export function formatNumber(value) {
    if (Number.isInteger(value) && Math.abs(value) < 1e15)
        return String(value);
    const rounded = Number(value.toPrecision(12));
    return String(rounded);
}
//# sourceMappingURL=calc.js.map
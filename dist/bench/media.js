/**
 * bench/media.ts —— 面向不稳定网络的通用媒体/页面下载工具。
 *
 * Node 的 fetch 在部分网络环境（IPv6/DNS 异常、连接被重置等）会超时或失败，而系统 curl
 * 通常仍可访问；这里提供带 curl 兜底的远程图片下载，供题面图片与读图链路复用。
 * 不依赖具体题目或站点，也不包含任何答案/规则。
 */
import { spawn } from 'node:child_process';
import { BROWSER_UA } from '../utils/http.js';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
/**
 * 用系统 curl 下载二进制内容（fetch 失败时的兜底）。
 * 注意：Node fetch 的 Range 头写 "bytes=0-262143"，而 curl -r 只认 "0-262143"，
 * 传入时统一去掉 "bytes=" 前缀，否则会发出非法 Range 被服务器回 416。
 */
export function curlFetch(url, opts = {}) {
    return new Promise((resolve) => {
        const timeoutMs = Math.max(2000, opts.timeoutMs ?? 8000);
        const args = [
            '-sS',
            '-L',
            ...(opts.compressed === false ? [] : ['--compressed']),
            '--max-time',
            String(Math.max(2, Math.ceil(timeoutMs / 1000))),
            '-A',
            opts.ua || BROWSER_UA,
        ];
        if (opts.referer)
            args.push('-e', opts.referer);
        if (opts.range)
            args.push('-r', opts.range.replace(/^bytes=/i, ''));
        args.push(url);
        let child;
        try {
            child = spawn('curl', args, { windowsHide: true });
        }
        catch {
            resolve(null);
            return;
        }
        const chunks = [];
        let size = 0;
        let settled = false;
        let stderr = '';
        const limit = opts.maxBytes ?? 20 * 1024 * 1024;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                child.kill();
            }
            catch { /* ignore */ }
            resolve(value);
        };
        const timer = setTimeout(() => finish(chunks.length > 0 ? Buffer.concat(chunks) : null), timeoutMs + 1500);
        child.stdout?.on('data', (data) => {
            size += data.length;
            if (size > limit) {
                finish(null);
                return;
            }
            chunks.push(data);
        });
        child.stderr?.on('data', (data) => {
            if (stderr.length < 400)
                stderr += data.toString('utf8');
        });
        child.on('error', () => finish(null));
        child.on('close', (code) => {
            const detail = stderr.replace(/\s+/g, ' ').trim().slice(0, 120);
            opts.onInfo?.(`curl exit=${code ?? '?'} bytes=${size}${detail ? ` err=${detail}` : ''}`);
            if (code === 0 || chunks.length > 0)
                finish(Buffer.concat(chunks));
            else
                finish(null);
        });
    });
}
/**
 * 按文件头识别真实图片类型（PNG/JPEG/GIF/WEBP/BMP）；内容不是图片（如过期链接返回的 XML/HTML 错误页）返回空串。
 * 用于拦截「Content-Type 标成 image/* 或链接以 .jpg 结尾、实际却是错误页」的假图片。
 */
export function detectImageMime(buffer) {
    if (!buffer || buffer.length < 4)
        return '';
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
        return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
        return 'image/jpeg';
    if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8')
        return 'image/gif';
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP')
        return 'image/webp';
    if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM')
        return 'image/bmp';
    return '';
}
/**
 * 通用远程图片下载：Node fetch 失败/超时后自动用系统 curl 兜底，可选 Referer 绕过图床防盗链。
 * 下载结果必须通过文件头校验（真实图片），避免把过期链接返回的 XML/HTML 错误页当图片交给视觉模型。
 * 返回图片 Buffer；两种方式都失败或内容不是图片时返回 null。
 */
export async function fetchRemoteImage(url, opts = {}) {
    const timeoutMs = Math.max(3000, opts.timeoutMs ?? 15_000);
    const ua = opts.ua || IPHONE_UA;
    try {
        const res = await fetch(url, {
            headers: {
                'User-Agent': ua,
                Accept: 'image/*,*/*;q=0.8',
                ...(opts.referer ? { Referer: opts.referer } : {}),
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(Math.min(8000, timeoutMs)),
        });
        if (res.ok) {
            const type = res.headers.get('content-type') || '';
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > 0
                && buf.length <= 15 * 1024 * 1024
                && (/image\//i.test(type) || /\.(?:jpe?g|png|webp|gif)(?:\?|$)/i.test(url))
                && detectImageMime(buf))
                return buf;
        }
    }
    catch {
        // 用 curl 兜底
    }
    const fallback = await curlFetch(url, { ua, timeoutMs, referer: opts.referer, maxBytes: 15 * 1024 * 1024 });
    return fallback && fallback.length > 0 && detectImageMime(fallback) ? fallback : null;
}
//# sourceMappingURL=media.js.map
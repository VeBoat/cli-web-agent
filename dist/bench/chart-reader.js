/**
 * bench/chart-reader.ts —— 通用折线图 PNG 像素读数（不依赖题面、不写死任何答案）。
 *
 * 用途：部分题目需要比较折线图两条曲线在离散刻度上的高低，视觉大模型读数偶尔不稳定；
 * 这里对 PNG 折线图做基础像素解析：解码 PNG → 按颜色分离两条曲线（取最大连通域以排除图例小色块）
 * → 提取每条曲线的折点 → 在相同横坐标上逐点比较上下位置，生成可供模型核对的读数文本。
 *
 * 仅支持 8-bit 非隔行 PNG；识别失败时返回空字符串，不影响原有流程。
 */
import zlib from 'node:zlib';
function decodePng(buf) {
    if (!buf || buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47)
        return null;
    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idat = [];
    while (pos + 8 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        if (len < 0 || pos + 12 + len > buf.length)
            break;
        const type = buf.toString('ascii', pos + 4, pos + 8);
        const data = buf.subarray(pos + 8, pos + 8 + len);
        pos += 12 + len;
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
            interlace = data[12];
        }
        else if (type === 'IDAT') {
            idat.push(data);
        }
        else if (type === 'IEND') {
            break;
        }
    }
    if (!width || !height || width * height > 4_000_000 || bitDepth !== 8 || interlace !== 0)
        return null;
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
    if (!channels)
        return null;
    let raw;
    try {
        raw = zlib.inflateSync(Buffer.concat(idat));
    }
    catch {
        return null;
    }
    const stride = width * channels;
    if (raw.length < (stride + 1) * height)
        return null;
    const rgb = Buffer.alloc(width * height * 3);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
        const ft = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
        const cur = Buffer.alloc(stride);
        for (let x = 0; x < stride; x++) {
            const a = x >= channels ? cur[x - channels] : 0;
            const b = prev[x];
            const c = x >= channels ? prev[x - channels] : 0;
            let v = line[x];
            if (ft === 1)
                v = (v + a) & 255;
            else if (ft === 2)
                v = (v + b) & 255;
            else if (ft === 3)
                v = (v + Math.floor((a + b) / 2)) & 255;
            else if (ft === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
            }
            cur[x] = v;
        }
        for (let x = 0; x < width; x++) {
            const src = x * channels;
            const dst = (y * width + x) * 3;
            if (channels >= 3) {
                rgb[dst] = cur[src];
                rgb[dst + 1] = cur[src + 1];
                rgb[dst + 2] = cur[src + 2];
            }
            else {
                rgb[dst] = rgb[dst + 1] = rgb[dst + 2] = cur[src];
            }
        }
        prev = cur;
    }
    return { width, height, rgb };
}
function colorMask(img, kind) {
    const { width, height, rgb } = img;
    const mask = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
        const r = rgb[i * 3];
        const g = rgb[i * 3 + 1];
        const b = rgb[i * 3 + 2];
        if (kind === 'blue') {
            if (b - r > 40 && b > 110 && g > 40 && b >= g - 5)
                mask[i] = 1;
        }
        else if (r - b > 80 && r > 150 && g > 45 && g < 195 && b < 150) {
            mask[i] = 1;
        }
    }
    return mask;
}
/**
 * 保留曲线本体像素（可能被另一条曲线遮挡而分成多段），排除图例里的短横线色块。
 * 图例色块特征是「很扁的短水平条」：包围盒高度 ≤ 5px、宽度 ≤ 70px。
 */
function curveComponentMask(mask, width, height) {
    const seen = new Uint8Array(width * height);
    const out = new Uint8Array(width * height);
    const stack = [];
    for (let start = 0; start < mask.length; start++) {
        if (!mask[start] || seen[start])
            continue;
        const comp = [];
        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;
        stack.length = 0;
        stack.push(start);
        seen[start] = 1;
        while (stack.length > 0) {
            const idx = stack.pop();
            comp.push(idx);
            const x = idx % width;
            const y = Math.floor(idx / width);
            if (x < minX)
                minX = x;
            if (x > maxX)
                maxX = x;
            if (y < minY)
                minY = y;
            if (y > maxY)
                maxY = y;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy)
                        continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= width || ny >= height)
                        continue;
                    const ni = ny * width + nx;
                    if (mask[ni] && !seen[ni]) {
                        seen[ni] = 1;
                        stack.push(ni);
                    }
                }
            }
        }
        const boxW = maxX - minX + 1;
        const boxH = maxY - minY + 1;
        if (comp.length < 8)
            continue;
        if (boxH <= 5 && boxW <= 70)
            continue; // 图例色块：短而扁的水平小条
        for (const idx of comp)
            out[idx] = 1;
    }
    return out;
}
function curveFromComponent(comp, width, height) {
    const ys = new Array(width).fill(null);
    let minX = width;
    let maxX = -1;
    for (let x = 0; x < width; x++) {
        const col = [];
        for (let y = 0; y < height; y++)
            if (comp[y * width + x])
                col.push(y);
        if (col.length === 0)
            continue;
        col.sort((a, b) => a - b);
        ys[x] = col[Math.floor(col.length / 2)];
        if (x < minX)
            minX = x;
        if (x > maxX)
            maxX = x;
    }
    if (maxX < 0)
        return [];
    // 被另一条曲线遮挡的少数列做线性插值补点，得到连续折线
    const points = [];
    let prevIdx = -1;
    for (let x = minX; x <= maxX; x++) {
        if (ys[x] !== null) {
            if (prevIdx >= 0 && x - prevIdx > 1) {
                const y0 = ys[prevIdx];
                const y1 = ys[x];
                for (let k = prevIdx + 1; k < x; k++) {
                    points.push({ x: k, y: y0 + ((y1 - y0) * (k - prevIdx)) / (x - prevIdx) });
                }
            }
            points.push({ x, y: ys[x] });
            prevIdx = x;
        }
    }
    return points;
}
function pointSegmentDistance(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (dx === 0 && dy === 0)
        return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function simplifyCurve(points, epsilon) {
    if (points.length <= 2)
        return points.slice();
    const keep = new Array(points.length).fill(false);
    keep[0] = true;
    keep[points.length - 1] = true;
    const stack = [[0, points.length - 1]];
    while (stack.length > 0) {
        const [start, end] = stack.pop();
        let maxDist = 0;
        let maxIdx = -1;
        for (let i = start + 1; i < end; i++) {
            const dist = pointSegmentDistance(points[i], points[start], points[end]);
            if (dist > maxDist) {
                maxDist = dist;
                maxIdx = i;
            }
        }
        if (maxDist > epsilon && maxIdx > start && maxIdx < end) {
            keep[maxIdx] = true;
            stack.push([start, maxIdx], [maxIdx, end]);
        }
    }
    return points.filter((_, i) => keep[i]);
}
/** 检测横轴（底边轴线）位置以及轴线下方刻度线的 x 坐标；识别不到返回空数组。 */
function detectBottomTicks(img) {
    const { width, height, rgb } = img;
    const isDark = (x, y) => {
        const o = (y * width + x) * 3;
        return rgb[o] < 150 && rgb[o + 1] < 150 && rgb[o + 2] < 150;
    };
    let axisY = -1;
    let best = 0;
    for (let y = Math.floor(height * 0.55); y < height; y++) {
        let n = 0;
        for (let x = 0; x < width; x++)
            if (isDark(x, y))
                n++;
        if (n > best) {
            best = n;
            axisY = y;
        }
    }
    if (axisY < 0 || best < width * 0.35)
        return { ticks: [], axisY: -1 };
    const raw = [];
    for (let x = 0; x < width; x++) {
        let n = 0;
        for (let y = axisY + 1; y <= Math.min(height - 1, axisY + 8); y++)
            if (isDark(x, y))
                n++;
        if (n >= 2)
            raw.push(x);
    }
    const ticks = [];
    for (const x of raw) {
        if (ticks.length === 0 || x - ticks[ticks.length - 1] > 3)
            ticks.push(x);
        else
            ticks[ticks.length - 1] = Math.round((ticks[ticks.length - 1] + x) / 2);
    }
    return { ticks, axisY };
}
function yAtX(points, x) {
    let best = null;
    let bestDist = 4;
    for (const pt of points) {
        const d = Math.abs(pt.x - x);
        if (d < bestDist || (d === bestDist && best && pt.y < best.y)) {
            best = pt;
            bestDist = d;
        }
    }
    return best ? best.y : null;
}
/**
 * 解析蓝/橙双曲线 PNG 折线图的整数刻度读数；无法识别或无有效曲线时返回 null。
 */
export function readLineChartPng(buf) {
    const img = decodePng(buf);
    if (!img)
        return null;
    const { width, height } = img;
    const blueComp = curveComponentMask(colorMask(img, 'blue'), width, height);
    const orangeComp = curveComponentMask(colorMask(img, 'orange'), width, height);
    const blueRaw = curveFromComponent(blueComp, width, height);
    const orangeRaw = curveFromComponent(orangeComp, width, height);
    if (blueRaw.length < 30 || orangeRaw.length < 30)
        return null;
    const bluePts = simplifyCurve(blueRaw, 1.3);
    const orangePts = simplifyCurve(orangeRaw, 1.3);
    if (bluePts.length < 6 || orangePts.length < 6)
        return null;
    // 以折点较多的曲线建立逐刻度横坐标（两曲线共用同一组整数横坐标）
    const base = bluePts.length >= orangePts.length ? bluePts : orangePts;
    // 去掉首尾可能由边界截断造成的异常横坐标重复
    const xs = [];
    for (const pt of base) {
        if (xs.length === 0 || pt.x - xs[xs.length - 1] >= 3)
            xs.push(pt.x);
    }
    if (xs.length < 5)
        return null;
    const diffs = [];
    for (let i = 1; i < xs.length; i++)
        diffs.push(xs[i] - xs[i - 1]);
    diffs.sort((a, b) => a - b);
    const spacing = diffs[Math.floor(diffs.length / 2)];
    if (!Number.isFinite(spacing) || spacing < 3)
        return null;
    // 折点检测可能因锯齿噪声多出/漏掉个别折点：优先用横轴刻度间距校正数据点数量与网格
    const firstX = xs[0];
    const lastX = xs[xs.length - 1];
    let estCount = Math.round((lastX - firstX) / spacing) + 1;
    let firstTickX = -1;
    let epochOffset = 1;
    const { ticks } = detectBottomTicks(img);
    if (ticks.length >= 3) {
        const tickDiffs = [];
        for (let i = 1; i < ticks.length; i++)
            tickDiffs.push(ticks[i] - ticks[i - 1]);
        tickDiffs.sort((a, b) => a - b);
        const tickInterval = tickDiffs[Math.floor(tickDiffs.length / 2)];
        if (tickInterval > spacing && tickInterval < spacing * 30) {
            const tickSpan = ticks[ticks.length - 1] - ticks[0];
            const tickSegments = Math.round(tickSpan / tickInterval);
            const pointsPerTick = Math.max(1, Math.round(tickInterval / spacing));
            const tickCount = tickSegments * pointsPerTick;
            if (tickCount >= 5 && tickCount <= 80 && Math.abs(tickCount - estCount) <= Math.max(3, Math.round(estCount * 0.15))) {
                estCount = tickCount;
                firstTickX = ticks[0];
            }
        }
    }
    if (firstTickX >= 0 && firstTickX < firstX) {
        const step = (lastX - firstX) / (estCount - 1);
        epochOffset = Math.max(0, Math.min(1, Math.round((firstX - firstTickX) / step)));
    }
    const sanitized = [];
    if (estCount >= 5 && estCount <= 80) {
        for (let i = 0; i < estCount; i++)
            sanitized.push(firstX + (i * (lastX - firstX)) / (estCount - 1));
    }
    else {
        for (const x of xs)
            sanitized.push(x);
    }
    const compareCount = Math.min(sanitized.length, 40);
    const orangeHigher = [];
    const blueHigher = [];
    const rows = [];
    for (let i = 0; i < compareCount; i++) {
        const x = sanitized[i];
        const by = yAtX(blueRaw, x);
        const oy = yAtX(orangeRaw, x);
        if (by === null || oy === null)
            continue;
        const delta = by - oy; // >0 表示橙色在更上方（数值更大）
        const epoch = i + epochOffset;
        if (delta > 0.9)
            orangeHigher.push(epoch);
        else if (delta < -0.9)
            blueHigher.push(epoch);
        if (i < 12)
            rows.push(`${epoch}:${delta > 0.9 ? '橙高' : delta < -0.9 ? '蓝高' : '接近'}(${delta.toFixed(0)}px)`);
    }
    if (orangeHigher.length + blueHigher.length === 0)
        return null;
    const total = compareCount;
    const startEpoch = epochOffset;
    const endEpoch = total - 1 + epochOffset;
    const text = [
        `程序逐像素解析该折线图（蓝/橙双曲线）：从左到右共识别 ${total} 个等距数据点，对应横轴整数刻度 ${startEpoch}..${endEpoch}（按横轴刻度位置推算；若横轴从 0 起且首点在其右侧一个点距，则首点即 epoch=1）。`,
        `逐点比较两条曲线高度：橙色曲线高于蓝色曲线的整数刻度：${orangeHigher.length ? orangeHigher.join('、') : '无'}；蓝色高于橙色：${blueHigher.length ? blueHigher.slice(0, 20).join('、') : '无'}（其余点几乎重合）。`,
        `前 12 个刻度逐点差值（同点纵坐标 蓝−橙，正值代表橙色更高）：${rows.join('；')}。`,
    ].join('\n');
    return { text, points: total, blueHigher, orangeHigher, xs: sanitized };
}
//# sourceMappingURL=chart-reader.js.map
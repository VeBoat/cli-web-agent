import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';

import { assertPublicUrl, Fetcher, isPrivateIp, isRedirectToSiteRoot, isSoftNotFoundTitle } from '../src/web/fetcher.js';
import { decodeBody, detectCharset, extractHtml, flattenJson, isPdfResponse } from '../src/web/extract.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('HTML 正文抽取', () => {
  const html = `<!doctype html>
<html><head>
  <title>普通标题</title>
  <meta property="og:title" content="真正的标题">
  <meta name="description" content="页面描述">
  <meta property="og:site_name" content="示例站点">
  <meta property="article:published_time" content="2026-12-01T08:00:00Z">
</head><body>
  <nav>首页 关于 登录 <a href="/x">导航链接</a></nav>
  <script>var secret = "should-not-appear";</script>
  <style>.a { color: red }</style>
  <article>
    <h1>正文标题</h1>
    <p>这是第一段正文，包含足够多的内容用于测试抽取逻辑是否保留段落结构。</p>
    <p>这是第二段正文，<a href="/ref">链接文字</a> 也应该保留下来，而标签本身应该被清理。</p>
    <ul><li>要点一</li><li>要点二</li></ul>
  </article>
  <aside class="sidebar">侧边栏广告</aside>
  <footer>版权所有</footer>
</body></html>`;

  it('取 og:title、meta 信息与显式正文容器，去掉导航/脚本/侧栏/页脚', () => {
    const page = extractHtml(html, 'https://example.com/a/b');
    expect(page.title).toBe('真正的标题');
    expect(page.description).toBe('页面描述');
    expect(page.siteName).toBe('示例站点');
    expect(page.publishedAt).toBe('2026-12-01T08:00:00Z');
    expect(page.text).toContain('这是第一段正文');
    expect(page.text).toContain('链接文字');
    expect(page.text).toContain('要点一');
    expect(page.text).not.toContain('should-not-appear');
    expect(page.text).not.toContain('侧边栏广告');
    expect(page.text).not.toContain('版权所有');
    expect(page.text).not.toContain('导航链接');
    // 块级元素保持换行
    expect(page.text.split('\n').length).toBeGreaterThan(3);
  });

  it('没有显式容器时退回 body 文本；title 缺失时回退 URL', () => {
    const page = extractHtml('<html><body><div>只有一小段没有语义标签的正文内容，测试回退。</div></body></html>', 'https://example.com/fallback');
    expect(page.title).toBe('https://example.com/fallback');
    expect(page.text).toContain('没有语义标签');
  });

  it('flattenJson 展平嵌套对象数组并截断超长文本', () => {
    const flat = flattenJson(JSON.stringify({ code: 0, data: { items: [{ name: 'a', tags: ['x', 'y'] }, { name: 'b' }], long: 'L'.repeat(1500) } }));
    expect(flat).toContain('code: 0');
    expect(flat).toContain('data.items[0].name: a');
    expect(flat).toContain('data.items[0].tags[1]: y');
    expect(flat).toContain('data.items[1].name: b');
    expect(flat).toContain('…');
    expect(flattenJson('not json')).toBe('not json');
  });

  it('识别 GBK 编码并正确解码', () => {
    const original = '<html><head><meta charset="gbk"></head><body><p>中文编码测试：人工智能</p></body></html>';
    const buffer = iconv.encode(original, 'gbk');
    expect(detectCharset(buffer, 'text/html')).toBe('gbk');
    expect(detectCharset(buffer, 'text/html; charset=utf-8')).toBe('utf-8');
    const text = decodeBody(buffer, 'text/html');
    expect(text).toContain('中文编码测试：人工智能');
    const page = extractHtml(text, 'https://example.com/gbk');
    expect(page.text).toContain('中文编码测试');
  });

  it('isPdfResponse 通过 content-type、%PDF 头或 .pdf 后缀判断', () => {
    const head = Buffer.from('%PDF-1.7');
    expect(isPdfResponse('https://x.com/a', 'application/pdf', Buffer.alloc(0))).toBe(true);
    expect(isPdfResponse('https://x.com/a', 'application/octet-stream', head)).toBe(true);
    expect(isPdfResponse('https://x.com/report.pdf?x=1', 'application/octet-stream', Buffer.alloc(0))).toBe(true);
    expect(isPdfResponse('https://x.com/a.html', 'text/html', Buffer.from('<html>'))).toBe(false);
  });
});

describe('SSRF 防护', () => {
  it('isPrivateIp 覆盖 IPv4/IPv6 的内网与保留网段', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('assertPublicUrl 拒绝非 http(s)、localhost、内网 IP 与解析到内网的域名', async () => {
    await expect(assertPublicUrl('file:///etc/passwd', { lookupImpl: publicLookup })).rejects.toThrow('http/https');
    await expect(assertPublicUrl('http://localhost:3000/', { lookupImpl: publicLookup })).rejects.toThrow('内网');
    await expect(assertPublicUrl('http://foo.local/', { lookupImpl: publicLookup })).rejects.toThrow('内网');
    await expect(assertPublicUrl('http://172.16.0.5/', { lookupImpl: publicLookup })).rejects.toThrow('内网');
    await expect(
      assertPublicUrl('http://rebind.example/', { lookupImpl: async () => [{ address: '10.0.0.8', family: 4 }] }),
    ).rejects.toThrow('内网');
    await expect(assertPublicUrl('https://example.com/ok', { lookupImpl: publicLookup })).resolves.toBeInstanceOf(URL);
  });
});

describe('Fetcher：抓取、降级与缓存', () => {
  const html = `<html><head><title>测试页</title></head><body><article><p>${'这是一段足够长的正文内容。'.repeat(20)}</p></article></body></html>`;

  it('抓取 HTML 并抽取正文；第二次命中缓存不再请求', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: false });
    const first = await fetcher.get('https://news.example.com/story');
    expect(first.error).toBeUndefined();
    expect(first.source).toBe('direct');
    expect(first.title).toBe('测试页');
    expect(first.text).toContain('这是一段足够长的正文内容');
    expect(first.meta?.kind).toBe('html');

    const second = await fetcher.get('https://news.example.com/story');
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);

    const fresh = await fetcher.get('https://news.example.com/story', { fresh: true });
    expect(fresh.cached).toBeUndefined();
    expect(calls).toBe(2);
  });

  it('SSRF 地址直接返回错误且不发起请求；重定向到内网同样被拒绝', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: false });

    const local = await fetcher.get('http://127.0.0.1:8080/api');
    expect(local.error).toContain('内网');
    expect(local.text).toBe('');
    const internal = await fetcher.get('http://localhost/');
    expect(internal.error).toContain('内网');
    expect(calls).toBe(0);

    // 重定向到内网：第一跳公网返回 302，第二跳被拦住
    const redirectFetch = (async (input: any) => {
      if (String(input).includes('public.example')) {
        return new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/secret' } });
      }
      return new Response(html, { status: 200 });
    }) as typeof fetch;
    const fetcher2 = new Fetcher({ fetchImpl: redirectFetch, lookupImpl: publicLookup, jinaFallback: false });
    const redirected = await fetcher2.get('https://public.example/start');
    expect(redirected.error).toContain('内网');
    expect(redirected.text).toBe('');
  });

  it('跟随公网重定向并记录最终 URL；JSON 响应被展平；非网页内容报错', async () => {
    const fetchImpl = (async (input: any, init: any) => {
      expect(init.redirect).toBe('manual');
      const url = String(input);
      if (url === 'https://short.example/1') {
        return new Response(null, { status: 301, headers: { location: 'https://final.example/data' } });
      }
      if (url === 'https://final.example/data') {
        return new Response(JSON.stringify({ ok: true, list: [{ name: 'DeepSeek' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://img.example/a.png') {
        return new Response('x', { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://bin.example/a.zip') {
        return new Response('PK', { status: 200, headers: { 'content-type': 'application/zip' } });
      }
      return new Response('missing', { status: 404, statusText: 'Not Found', headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: false });

    const json = await fetcher.get('https://short.example/1');
    expect(json.error).toBeUndefined();
    expect(json.finalUrl).toBe('https://final.example/data');
    expect(json.meta?.kind).toBe('json');
    expect(json.text).toContain('list[0].name: DeepSeek');

    const image = await fetcher.get('https://img.example/a.png');
    expect(image.error).toContain('图片');
    const binary = await fetcher.get('https://bin.example/a.zip');
    expect(binary.error).toContain('不是网页内容');
    const missing = await fetcher.get('https://missing.example/page');
    expect(missing.error).toContain('404');
  });

  it('正文过短时降级到 Jina Reader；Firecrawl 失败信息可读', async () => {
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.startsWith('https://r.jina.ai/')) {
        return new Response('Title: Jina 标题\nURL Source: https://tiny.example/x\n\nMarkdown Content:\n这是 Jina 返回的长正文内容。', { status: 200 });
      }
      if (url === 'https://api.firecrawl.dev/v2/scrape') {
        return new Response(JSON.stringify({ success: false, code: 'insufficient_credits', error: 'Insufficient credits' }), { status: 200 });
      }
      return new Response('<html><body><p>短</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: true, firecrawlApiKey: 'test-key' });
    const result = await fetcher.get('https://tiny.example/x');
    expect(result.source).toBe('jina');
    expect(result.title).toBe('Jina 标题');
    expect(result.text).toContain('Jina 返回的长正文');
    expect(result.text).not.toContain('URL Source');

    // 直接测 Firecrawl 通道（通过私有方法访问，验证失败信息可读）
    const fire = await (fetcher as unknown as { fetchFirecrawl(url: string): Promise<{ error?: string; source: string }> }).fetchFirecrawl('https://tiny.example/y');
    expect(fire.source).toBe('firecrawl');
    expect(fire.error).toContain('insufficient_credits');
  });
});

describe('HTML 表格抽取', () => {
  it('表格单元格之间保留分隔符，便于按行还原数据', () => {
    const page = extractHtml('<html><body><article><p>正文。</p><table><tr><th>名称</th><th>地区</th></tr><tr><td>甲</td><td>乙</td></tr></table></article></body></html>', 'https://example.com/t');
    expect(page.text).toContain('名称');
    expect(page.text.replace(/\s+/g, ' ')).toMatch(/名称\s*\|\s*地区/);
    expect(page.text.replace(/\s+/g, ' ')).toMatch(/甲\s*\|\s*乙/);
  });
});

describe('失效链接识别：重定向回首页与软 404', () => {
  const html = `<html><head><title>站点首页</title></head><body><article><p>${'首页内容。'.repeat(40)}</p></article></body></html>`;

  it('isRedirectToSiteRoot 只对「有具体路径却跳回首页」生效', () => {
    expect(isRedirectToSiteRoot('https://results.example.gov/12246/default.htm', 'https://www.example.gov/')).toBe(true);
    expect(isRedirectToSiteRoot('https://example.com/?p=123', 'https://example.com/')).toBe(true);
    expect(isRedirectToSiteRoot('https://example.com/old', 'https://example.com/index.html')).toBe(true);
    // 正常的深层跳转或原本就是首页不被视为异常
    expect(isRedirectToSiteRoot('https://short.example/1', 'https://final.example/data')).toBe(false);
    expect(isRedirectToSiteRoot('https://example.com/', 'https://www.example.com/')).toBe(false);
    expect(isRedirectToSiteRoot('https://example.com/index.htm', 'https://example.com/')).toBe(false);
    expect(isRedirectToSiteRoot('https://example.com/a', 'https://example.com/a')).toBe(false);
  });

  it('isSoftNotFoundTitle 识别 404/页面不存在标题', () => {
    expect(isSoftNotFoundTitle('404 - Sauce not found - Australian Electoral Commission')).toBe(true);
    expect(isSoftNotFoundTitle('Page Not Found | Example')).toBe(true);
    expect(isSoftNotFoundTitle('页面不存在 - 某某网')).toBe(true);
    expect(isSoftNotFoundTitle('HTTP 404 - Wikipedia')).toBe(false);
    expect(isSoftNotFoundTitle('2004 Federal Election - Australian Electoral Commission')).toBe(false);
  });

  it('抓取时把重定向到首页判为失败，不把首页正文当证据', async () => {
    const fetchImpl = (async (input: any) => {
      if (String(input).includes('results.example.gov')) {
        return new Response(null, { status: 302, headers: { location: 'https://www.example.gov/' } });
      }
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: true });
    const result = await fetcher.get('https://results.example.gov/12246/default.htm');
    expect(result.error).toContain('站点首页');
    expect(result.text).toBe('');
    expect(result.meta?.kind).toBe('redirect-root');
    expect(result.finalUrl).toBe('https://www.example.gov/');
    // 原链接本来就是首页则正常放行
    const home = await fetcher.get('https://www.example.gov/');
    expect(home.error).toBeUndefined();
    expect(home.text.length).toBeGreaterThan(20);
  });

  it('HTTP 200 但标题是 404/页面不存在时判为失败', async () => {
    const notFound = `<html><head><title>404 - Sauce not found - Australian Electoral Commission</title></head><body><article><p>${'站点导航与说明。'.repeat(40)}</p></article></body></html>`;
    const fetchImpl = (async () => new Response(notFound, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch;
    const fetcher = new Fetcher({ fetchImpl, lookupImpl: publicLookup, jinaFallback: false });
    const result = await fetcher.get('https://www.example.gov/elections/federal_elections/2004/results/HouseResultsMenu-12246.htm');
    expect(result.error).toContain('错误提示页');
    expect(result.text).toBe('');
    expect(result.meta?.kind).toBe('soft-404');
  });
});

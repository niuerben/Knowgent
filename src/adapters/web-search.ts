import { ApplicationError } from '../application/errors.ts';

export type SearchProvider = 'none' | 'exa' | 'tavily' | 'bocha' | 'searxng';

export interface SearchSettings {
  provider: SearchProvider;
  baseUrl?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
}

export interface WebSearchResult {
  provider: Exclude<SearchProvider, 'none'>;
  query: string;
  results: SearchHit[];
}

const PRIVATE_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|.*\.local)$/i;

export function validatePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ApplicationError('INVALID_INPUT', 'URL 格式无效。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ApplicationError('INVALID_INPUT', '仅支持 http 或 https 链接。');
  }
  if (PRIVATE_HOST.test(url.hostname)) {
    throw new ApplicationError('FORBIDDEN', '禁止抓取本机或内网地址。');
  }
  return url;
}

export async function runWebSearch(
  provider: Exclude<SearchProvider, 'none'>,
  query: string,
  options: { apiKey?: string; baseUrl?: string; count?: number } = {},
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) throw new ApplicationError('INVALID_INPUT', '搜索关键词不能为空。');
  const count = Math.max(1, Math.min(10, options.count ?? 5));
  const signal = AbortSignal.timeout(20000);

  if (provider === 'exa') {
    const key = options.apiKey?.trim();
    if (!key) throw new ApplicationError('MODEL_NOT_CONFIGURED', '未配置 Exa API Key，请在设置页填写。');
    const endpoint = (options.baseUrl?.trim() || 'https://api.exa.ai').replace(/\/+$/, '');
    const res = await fetch(`${endpoint}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({
        query: q,
        numResults: count,
        type: 'auto',
        contents: { text: { maxCharacters: 1500 } },
      }),
      signal,
    });
    if (!res.ok) throw new ApplicationError('RUNTIME_ERROR', `Exa 搜索失败（HTTP ${res.status}），请检查 API Key 或网络。`);
    const data = await res.json() as { results?: Array<{ title?: string; url?: string; text?: string; publishedDate?: string }> };
    return {
      provider: 'exa',
      query: q,
      results: (data.results ?? []).slice(0, count).map((r) => ({
        title: r.title?.trim() || r.url || 'Untitled',
        url: r.url ?? '',
        snippet: (r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200),
        ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
      })),
    };
  }

  if (provider === 'tavily') {
    const key = options.apiKey?.trim();
    if (!key) throw new ApplicationError('MODEL_NOT_CONFIGURED', '未配置 Tavily API Key，请在设置页填写。');
    const endpoint = (options.baseUrl?.trim() || 'https://api.tavily.com').replace(/\/+$/, '');
    const res = await fetch(`${endpoint}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        query: q,
        max_results: count,
        search_depth: 'basic',
        include_answer: false,
      }),
      signal,
    });
    if (!res.ok) throw new ApplicationError('RUNTIME_ERROR', `Tavily 搜索失败（HTTP ${res.status}），请检查 API Key 或网络。`);
    const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }> };
    return {
      provider: 'tavily',
      query: q,
      results: (data.results ?? []).slice(0, count).map((r) => ({
        title: r.title?.trim() || r.url || 'Untitled',
        url: r.url ?? '',
        snippet: (r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200),
        ...(r.published_date ? { publishedDate: r.published_date } : {}),
      })),
    };
  }

  if (provider === 'bocha') {
    const key = options.apiKey?.trim();
    if (!key) throw new ApplicationError('MODEL_NOT_CONFIGURED', '未配置博查（Bocha）API Key，请在设置页填写。');
    const endpoint = (options.baseUrl?.trim() || 'https://api.bochaai.com').replace(/\/+$/, '');
    const res = await fetch(`${endpoint}/v1/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: q, count, summary: true }),
      signal,
    });
    if (!res.ok) throw new ApplicationError('RUNTIME_ERROR', `博查搜索失败（HTTP ${res.status}），请检查 API Key 或网络。`);
    const data = await res.json() as {
      data?: { webPages?: { value?: Array<{ name?: string; url?: string; summary?: string; snippet?: string; datePublished?: string }> } };
    };
    const list = data.data?.webPages?.value ?? [];
    return {
      provider: 'bocha',
      query: q,
      results: list.slice(0, count).map((r) => ({
        title: r.name?.trim() || r.url || 'Untitled',
        url: r.url ?? '',
        snippet: (r.summary || r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
        ...(r.datePublished ? { publishedDate: r.datePublished } : {}),
      })),
    };
  }

  // SearXNG (self-hosted, keyless)
  const base = options.baseUrl?.trim();
  if (!base) throw new ApplicationError('MODEL_NOT_CONFIGURED', '未配置 SearXNG 服务地址，请在设置页填写。');
  let parsedBase: URL;
  try {
    parsedBase = new URL(base);
  } catch {
    throw new ApplicationError('INVALID_INPUT', 'SearXNG 服务地址格式无效。');
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new ApplicationError('INVALID_INPUT', 'SearXNG 仅支持 http 或 https 地址。');
  }
  const searchUrl = new URL('/search', parsedBase);
  searchUrl.searchParams.set('q', q);
  searchUrl.searchParams.set('format', 'json');
  const res = await fetch(searchUrl, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw new ApplicationError('RUNTIME_ERROR', `SearXNG 搜索失败（HTTP ${res.status}），请确认实例开启了 JSON 格式。`);
  const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }> };
  return {
    provider: 'searxng',
    query: q,
    results: (data.results ?? []).slice(0, count).map((r) => ({
      title: r.title?.trim() || r.url || 'Untitled',
      url: r.url ?? '',
      snippet: (r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200),
      ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
    })),
  };
}

function htmlToReadableText(html: string): { title: string; content: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const cleaned = html
    .replace(/<(script|style|noscript|svg|nav|footer|aside|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr|\/blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { title, content: cleaned.slice(0, 24000) };
}

export async function runWebFetch(rawUrl: string): Promise<{ url: string; title: string; content: string }> {
  const url = validatePublicUrl(rawUrl);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Knowgent/0.1 (+https://github.com/rider-amazon/Knowgent)', Accept: 'text/html,text/plain,application/json;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new ApplicationError('RUNTIME_ERROR', `网页抓取失败（HTTP ${res.status}）。`);
  const contentType = res.headers.get('content-type') ?? '';
  if (!/^(text\/|application\/json|application\/xml|application\/xhtml)/i.test(contentType)) {
    throw new ApplicationError('NOT_SUPPORTED', `不支持抓取此内容类型：${contentType || 'unknown'}`);
  }
  const text = (await res.text()).slice(0, 1024 * 1024);
  if (/text\/html|application\/xhtml/i.test(contentType)) {
    const parsed = htmlToReadableText(text);
    return { url: res.url || url.toString(), title: parsed.title, content: parsed.content };
  }
  return { url: res.url || url.toString(), title: '', content: text.slice(0, 24000) };
}

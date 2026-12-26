import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeachingBackend } from '../src/application/backend.ts';
import { runWebSearch, runWebFetch, validatePublicUrl } from '../src/adapters/web-search.ts';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe('multi-engine web search and safe web_fetch', () => {
  it('saves search provider and key in auth.json without exposing plaintext, and calls Exa', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'knowgent-search-test-'));
    dirs.push(dir);
    const app = new TeachingBackend(dir);
    try {
      const updated = await app.execute({
        type: 'settings.update',
        expectedRevision: 0,
        patch: { search: { provider: 'exa' } },
        searchApiKey: 'exa-secret-test-key',
        searchApiKeyProvider: 'exa',
      }) as { ok: boolean; data?: { search?: { provider: string }; searchKeyConfiguredByProvider?: Record<string, boolean> } };

      expect(updated.ok).toBe(true);
      expect(updated.data?.search?.provider).toBe('exa');
      expect(updated.data?.searchKeyConfiguredByProvider?.exa).toBe(true);
      expect(JSON.stringify(updated)).not.toContain('exa-secret-test-key');

      const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        results: [{ title: 'Huffman Coding', url: 'https://example.org/huffman', text: 'Greedy optimal prefix codes.' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

      const res = await app.settings.webSearch('Huffman coding', 3);
      expect(res.provider).toBe('exa');
      expect(res.results).toHaveLength(1);
      expect(res.results[0].title).toBe('Huffman Coding');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = mockFetch.mock.calls[0];
      expect(String(calledUrl)).toBe('https://api.exa.ai/search');
      expect((init?.headers as Record<string, string>)['x-api-key']).toBe('exa-secret-test-key');
    } finally {
      await app.dispose();
    }
  });

  it('supports Tavily, Bocha, and keyless SearXNG', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ title: 'T1', url: 'https://a.test', content: 'Tavily snippet' }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { webPages: { value: [{ name: 'B1', url: 'https://b.test', summary: '博查摘要' }] } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ title: 'S1', url: 'https://s.test', content: 'SearXNG snippet' }] }), { status: 200 }));

    const t = await runWebSearch('tavily', 'q', { apiKey: 'tv-key' });
    expect(t.results[0]).toMatchObject({ title: 'T1', snippet: 'Tavily snippet' });

    const b = await runWebSearch('bocha', '哈夫曼树', { apiKey: 'bc-key' });
    expect(b.results[0]).toMatchObject({ title: 'B1', snippet: '博查摘要' });

    const s = await runWebSearch('searxng', 'q', { baseUrl: 'https://searx.example.org' });
    expect(s.results[0]).toMatchObject({ title: 'S1', snippet: 'SearXNG snippet' });
  });

  it('blocks SSRF to localhost/private IPs and strips scripts/styles in web_fetch', async () => {
    expect(() => validatePublicUrl('http://127.0.0.1:4317/api/query')).toThrow('禁止抓取本机或内网地址');
    expect(() => validatePublicUrl('http://192.168.1.1/admin')).toThrow('禁止抓取本机或内网地址');
    expect(() => validatePublicUrl('http://localhost:11434/v1')).toThrow('禁止抓取本机或内网地址');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      '<html><head><title>Doc Title</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>World</p></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    ));
    const page = await runWebFetch('https://example.org/doc');
    expect(page.title).toBe('Doc Title');
    expect(page.content).toContain('Hello');
    expect(page.content).toContain('World');
    expect(page.content).not.toContain('alert(1)');
    expect(page.content).not.toContain('color:red');
  });
});

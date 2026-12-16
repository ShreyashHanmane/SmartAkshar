import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGeminiProvider, GeminiProvider } from './gemini.ts';
import { AiProviderError } from './provider.ts';

const input = () => ({ system: 'S', prompt: 'P', maxOutputTokens: 100, signal: new AbortController().signal });

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

async function failure(p: Promise<unknown>): Promise<AiProviderError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof AiProviderError) return error;
    throw error;
  }
  throw new Error('expected an AiProviderError');
}

afterEach(() => vi.unstubAllGlobals());

describe('GeminiProvider', () => {
  it('turns thinking down so it cannot eat the whole output budget', async () => {
    const ok = { candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] };
    for (const [model, expected] of [
      ['gemini-3.5-flash', { thinkingLevel: 'minimal' }],
      ['gemini-2.5-flash', { thinkingBudget: 0 }],
    ] as const) {
      const fn = stubFetch(200, ok);
      expect((await new GeminiProvider('k', model).generate(input())).text).toBe('hi');
      const init = (fn.mock.calls[0] as unknown as [string, RequestInit])[1];
      expect(JSON.parse(init.body as string).generationConfig.thinkingConfig).toEqual(expected);
    }
  });

  it('reports the upstream status (code name only) for retired models', async () => {
    stubFetch(404, { error: { status: 'NOT_FOUND', message: 'models/x is no longer available' } });
    const err = await failure(new GeminiProvider('k', 'x').generate(input()));
    expect([err.code, err.detail]).toEqual(['provider', 'http-404 NOT_FOUND']);
  });

  it('reports why an answer came back empty', async () => {
    stubFetch(200, { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] });
    const err = await failure(new GeminiProvider('k', 'gemini-3.5-flash').generate(input()));
    expect([err.code, err.detail]).toEqual(['provider', 'empty MAX_TOKENS']);
  });

  it('omits thinkingConfig for gemini-2.0 models', async () => {
    const ok = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
    const fn = stubFetch(200, ok);
    expect((await new GeminiProvider('k', 'gemini-2.0-flash').generate(input())).text).toBe('ok');
    const init = (fn.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).generationConfig.thinkingConfig).toBeUndefined();
  });

  it('falls back across default models on 404 when no model is configured', async () => {
    const ok = { candidates: [{ content: { parts: [{ text: 'fallback ok' }] }, finishReason: 'STOP' }] };
    const urls: string[] = [];
    const fn = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('gemini-3.5-flash')) {
        return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
      }
      return new Response(JSON.stringify(ok), { status: 200 });
    });
    vi.stubGlobal('fetch', fn);
    const out = await createGeminiProvider('k').generate(input());
    expect(out.text).toBe('fallback ok');
    expect(urls.map((u) => /models\/([^:]+)/.exec(u)?.[1])).toEqual(['gemini-3.5-flash', 'gemini-2.5-flash']);
  });

  it('does not fall back when a model is explicitly configured', async () => {
    const fn = stubFetch(404, { error: { status: 'NOT_FOUND' } });
    const err = await failure(createGeminiProvider('k', 'gemini-custom').generate(input()));
    expect([err.code, err.detail]).toEqual(['provider', 'http-404 NOT_FOUND']);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../shared/schemas';

describe('profile settings persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('recovers from corrupted localStorage and notifies subscribers on saveSettings', async () => {
    const store = new Map<string, string>([['akshar:settings', '{bad-json']]);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ...DEFAULT_SETTINGS, theme: 'dark' }), { status: 200 })),
    );

    const { onTopic } = await import('./events');
    const { saveSettings } = await import('./profile');

    const refreshed = vi.fn();
    const off = onTopic(['settings'], refreshed);

    await expect(saveSettings('u1', { theme: 'dark' })).resolves.toBeUndefined();
    expect(JSON.parse(store.get('akshar:settings') ?? '{}')).toMatchObject({ theme: 'dark' });
    expect(refreshed).toHaveBeenCalledTimes(1);
    off();
  });
});

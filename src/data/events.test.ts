import { afterEach, describe, expect, it, vi } from 'vitest';

describe('events stream and local topic notifications', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('handles serverless ping events cleanly without dropping reachability or triggering reconnect loops', async () => {
    const instances: {
      close: ReturnType<typeof vi.fn>;
      emit: (type: string) => void;
    }[] = [];

    class MockEventSource {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      readyState = 1;
      close = vi.fn();
      private handlers = new Map<string, (() => void)[]>();
      constructor(_url: string) {
        instances.push({
          close: this.close,
          emit: (type: string) => {
            for (const fn of this.handlers.get(type) ?? []) fn();
          },
        });
      }
      addEventListener(type: string, fn: () => void) {
        const list = this.handlers.get(type) ?? [];
        list.push(fn);
        this.handlers.set(type, list);
      }
    }

    vi.stubGlobal('EventSource', MockEventSource);
    const { notifyTopics, onConnection, onTopic } = await import('./events');

    const status = vi.fn();
    const offConn = onConnection(status);
    const refresh = vi.fn();
    const offTopic = onTopic(['decks'], refresh);

    const instance = instances[0];
    expect(instance).toBeDefined();
    instance?.emit('ping');
    expect(instance?.close).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenLastCalledWith(true);

    notifyTopics('decks');
    expect(refresh).toHaveBeenCalledTimes(1);

    offConn();
    offTopic();
  });
});

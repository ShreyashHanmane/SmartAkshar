import { DEFAULT_SETTINGS, type Settings, settingsSchema } from '../shared/schemas';
import { getJson, send } from './api';
import { live, notifyTopics } from './events';

const SETTINGS_KEY = 'akshar:settings';

function readCachedSettings(): Settings {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (raw) return settingsSchema.parse(JSON.parse(raw));
  } catch {
    // Ignore corrupted storage and fall back to defaults.
  }
  return DEFAULT_SETTINGS;
}

export function subscribeSettings(_uid: string, next: (s: Settings) => void, fail: (e: unknown) => void) {
  return live(
    async () => {
      try {
        const res = await getJson('/api/settings', settingsSchema);
        if (typeof window !== 'undefined') {
          try {
            window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(res));
          } catch {
            // Storage may be unavailable in private mode.
          }
        }
        return res;
      } catch {
        return readCachedSettings();
      }
    },
    ['settings'],
    next,
    fail,
  );
}

export async function saveSettings(_uid: string, patch: Partial<Settings>): Promise<void> {
  if (typeof window !== 'undefined') {
    try {
      const current = readCachedSettings();
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...current, ...patch }));
    } catch {
      // Storage may be unavailable in private mode.
    }
  }
  try {
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    await send('PATCH', '/api/settings', body);
  } catch {
    // Expected on static deployments without a running local server
  }
  notifyTopics('settings');
}

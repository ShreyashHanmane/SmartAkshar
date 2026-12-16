import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { LOCAL_KEY_PREFIX } from '../../data/auth';
import { DEFAULT_SETTINGS, type Settings } from '../../data/models';
import { saveSettings, subscribeSettings } from '../../data/profile';
import { useLive } from '../../data/useLive';
import { t } from '../../i18n/i18n';
import { applyAppearance } from '../../theme/appearance';
import { useToast } from '../../ui/Toast';
import { useSession } from '../session/SessionProvider';

export const APPEARANCE_CACHE_KEY = `${LOCAL_KEY_PREFIX}appearance`;

interface SettingsValue {
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
}

const SettingsContext = createContext<SettingsValue>({ settings: DEFAULT_SETTINGS, update: () => undefined });

/**
 * Loads the signed-in user's saved settings and applies theme + text size.
 * Changes apply instantly (optimistic) and are saved to the backend/cache; the last
 * appearance is cached locally so the next page load paints in the right theme.
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const toast = useToast();
  const uid = session.status === 'signedIn' ? session.user.uid : null;
  const inFlightRef = useRef<Partial<Record<keyof Settings, number>>>({});
  const latestDataRef = useRef<Settings | null>(null);
  const [pending, setPending] = useState<Partial<Settings>>({});

  const live = useLive<Settings>(uid, (next, fail) =>
    uid
      ? subscribeSettings(
          uid,
          (data) => {
            latestDataRef.current = data;
            setPending((prev) => {
              let changed = false;
              const nextPending: Partial<Settings> = {};
              for (const [k, v] of Object.entries(prev)) {
                const key = k as keyof Settings;
                if ((inFlightRef.current[key] ?? 0) === 0 && data[key] === v) {
                  changed = true;
                } else {
                  (nextPending as Record<string, unknown>)[key] = v;
                }
              }
              return changed ? nextPending : prev;
            });
            next(data);
          },
          fail,
        )
      : () => undefined,
  );

  const settings = useMemo<Settings>(
    () => ({ ...(live.status === 'ready' ? live.data : DEFAULT_SETTINGS), ...pending }),
    [live, pending],
  );

  useEffect(() => {
    if (live.status !== 'ready' && Object.keys(pending).length === 0) return;
    const appearance = { theme: settings.theme, textSize: settings.textSize };
    applyAppearance(document.documentElement, appearance);
    try {
      localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(appearance));
    } catch {
      // Storage may be unavailable (private mode); the saved setting still applies.
    }
  }, [live.status, pending, settings.theme, settings.textSize]);

  const update = useCallback(
    (patch: Partial<Settings>) => {
      if (!uid) return;
      const keys = Object.keys(patch) as (keyof Settings)[];
      for (const key of keys) {
        inFlightRef.current[key] = (inFlightRef.current[key] ?? 0) + 1;
      }
      const drop = (force: boolean) =>
        setPending((p) =>
          Object.fromEntries(
            Object.entries(p).filter(([key, val]) => {
              const k = key as keyof Settings;
              if (!(k in patch)) return true;
              if (force) return false;
              const confirmed = latestDataRef.current;
              if ((inFlightRef.current[k] ?? 0) === 0 && confirmed && confirmed[k] === val) {
                return false;
              }
              return true;
            }),
          ) as Partial<Settings>,
        );
      setPending((p) => ({ ...p, ...patch }));
      saveSettings(uid, patch)
        .then(() => {
          for (const key of keys) {
            inFlightRef.current[key] = Math.max(0, (inFlightRef.current[key] ?? 1) - 1);
          }
          drop(false);
          toast.success(t('settings.saved'));
        })
        .catch(() => {
          for (const key of keys) {
            inFlightRef.current[key] = Math.max(0, (inFlightRef.current[key] ?? 1) - 1);
          }
          drop(true);
          toast.error(t('settings.saveFailed'));
        });
    },
    [uid, toast],
  );

  return <SettingsContext.Provider value={{ settings, update }}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  return useContext(SettingsContext);
}

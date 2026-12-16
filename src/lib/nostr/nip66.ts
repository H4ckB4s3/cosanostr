import { eventStore, normalizeRelayUrl } from './eventStore.ts';
import type { Nip66RelayStatus, NostrEvent, PersonalRelayConfig } from '../types.ts';

export const PERSONAL_RELAY_STORAGE_KEY = 'cosanostr-personal-relay';
export const NIP66_ENABLED_STORAGE_KEY = 'cosanostr-nip66-enabled';
export const LOCAL_CACHE_ENABLED_STORAGE_KEY = 'cosanostr-local-cache-enabled';

export const DEFAULT_PERSONAL_RELAY: PersonalRelayConfig = {
  enabled: false,
  url: 'ws://127.0.0.1:4869',
  preferFirst: true,
};

export function loadLocalCacheEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(LOCAL_CACHE_ENABLED_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function saveLocalCacheEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LOCAL_CACHE_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore
  }
}

export function loadPersonalRelayConfig(): PersonalRelayConfig {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PERSONAL_RELAY };
    const raw = localStorage.getItem(PERSONAL_RELAY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PERSONAL_RELAY };
    const parsed = JSON.parse(raw) as Partial<PersonalRelayConfig>;
    return {
      enabled: Boolean(parsed.enabled),
      url: typeof parsed.url === 'string' && parsed.url.trim()
        ? parsed.url.trim()
        : DEFAULT_PERSONAL_RELAY.url,
      preferFirst: parsed.preferFirst !== false,
    };
  } catch {
    return { ...DEFAULT_PERSONAL_RELAY };
  }
}

export function savePersonalRelayConfig(cfg: PersonalRelayConfig): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PERSONAL_RELAY_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

export function clearPersonalRelayStorage(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(PERSONAL_RELAY_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function loadNip66Enabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(NIP66_ENABLED_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function saveNip66Enabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(NIP66_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore
  }
}

export interface ParsedNip66Status {
  url: string;
  status: Nip66RelayStatus;
  rttMs: number | null;
  updatedAt: number;
}

const BAD_NIP66_LABELS = new Set([
  'dead',
  'offline',
  'unreachable',
  'timeout',
  'error',
  'down',
  'dns-error',
  'tls-error',
]);

export function parseNip66Event(ev: NostrEvent): ParsedNip66Status | null {
  if (!ev || ev.kind !== 30166 || !Array.isArray(ev.tags)) return null;
  const dTag = ev.tags.find((t) => t[0] === 'd' && typeof t[1] === 'string');
  if (!dTag) return null;

  const url = normalizeRelayUrl(dTag[1]);
  if (!url) return null;

  let rttMs: number | null = null;
  const labels: string[] = [];
  let hasOpenTag = false;

  for (const tag of ev.tags) {
    if ((tag[0] === 'rtt-open' || tag[0] === 'rtt') && tag[1]) {
      const parsed = Number(tag[1]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        rttMs = parsed;
        hasOpenTag = true;
      }
    } else if (tag[0] === 'l' && tag[1]) {
      labels.push(tag[1].toLowerCase().trim());
    }
  }

  let status: Nip66RelayStatus = 'healthy';
  const hasBadLabel = labels.some((l) => BAD_NIP66_LABELS.has(l));
  if (hasBadLabel || (!hasOpenTag && labels.includes('failed'))) {
    status = 'dead';
  } else if (rttMs !== null) {
    if (rttMs > 4500) status = 'dead';
    else if (rttMs > 1800) status = 'degraded';
    else status = 'healthy';
  } else if (!hasOpenTag) {
    status = 'degraded';
  }

  return {
    url,
    status,
    rttMs,
    updatedAt: (ev.created_at || Math.floor(Date.now() / 1000)) * 1000,
  };
}

export function applyNip66Events(events: NostrEvent[]): number {
  let updated = 0;
  const newestByRelay = new Map<string, ParsedNip66Status>();

  for (const ev of events) {
    const parsed = parseNip66Event(ev);
    if (!parsed) continue;
    const prev = newestByRelay.get(parsed.url);
    if (!prev || parsed.updatedAt >= prev.updatedAt) {
      newestByRelay.set(parsed.url, parsed);
    }
  }

  for (const info of newestByRelay.values()) {
    const existing = eventStore.getRelayStatsSync(info.url);
    if (existing?.nip66UpdatedAt && existing.nip66UpdatedAt > info.updatedAt) {
      continue;
    }
    eventStore.updateRelayStats(info.url, (rec) => {
      rec.nip66Status = info.status;
      rec.nip66RttMs = info.rttMs;
      rec.nip66UpdatedAt = info.updatedAt;
    });
    updated += 1;
  }

  return updated;
}

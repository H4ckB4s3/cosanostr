import type { AppDirectoryEntry } from '../types.ts';

export const STAR_APPS_KEY = 'cosanostr-starred-apps';
export const CUSTOM_STORE_KEY = 'cosanostr-apps-store-v1';

export const COSANOSTR_APPS: AppDirectoryEntry[] = [
  {
    id: 'damus',
    name: 'Damus',
    developer: 'Damus Labs',
    description:
      'The original iOS Nostr client. Fast, native, and focused on the basics of following, posting, and relays.',
    image: '',
    domain: 'damus.io',
    github: 'https://github.com/damus-io/damus',
    icon: 'https://damus.io/favicon.ico',
    category: 'Mobile',
    install: true,
    installUrl: 'https://apps.apple.com/app/damus/id1628663131',
    featured: true,
  },
  {
    id: 'primal',
    name: 'Primal',
    developer: 'PrimalHQ',
    description:
      'A polished Nostr client for web and mobile with media hosting, wallet zaps, and a fast caching layer.',
    image: '',
    domain: 'primal.net',
    github: 'https://github.com/PrimalHQ',
    icon: 'https://primal.net/favicon.ico',
    category: 'Client',
    install: true,
    installUrl: 'https://primal.net',
    featured: true,
  },
  {
    id: 'amethyst',
    name: 'Amethyst',
    developer: 'Vitor Pamplona',
    description:
      'Feature-rich Android client with advanced relay management, NIP-17 chat, and deep filter controls.',
    image: '',
    domain: 'amethyst.social',
    github: 'https://github.com/vitorpamplona/amethyst',
    icon: '',
    category: 'Mobile',
    install: true,
    installUrl: 'https://play.google.com/store/apps/details?id=com.vitorpamplona.amethyst',
  },
  {
    id: 'amber',
    name: 'Amber',
    developer: 'greenart7c3',
    description:
      'Android Nostr event signer using NIP-46. Keeps your nsec segregated in a dedicated app as a remote signing device.',
    image: '',
    domain: '',
    github: 'https://github.com/greenart7c3/Amber',
    icon: '',
    category: 'Signer',
    install: true,
    installUrl: 'https://github.com/greenart7c3/Amber/releases',
    featured: true,
  },
  {
    id: 'snort',
    name: 'Snort',
    developer: 'Kieran',
    description:
      'A modern web client with a clean interface and strong filter controls for the timeline.',
    image: '',
    domain: 'snort.social',
    github: 'https://github.com/v0l/snort',
    icon: 'https://snort.social/favicon.ico',
    category: 'Web',
    install: true,
    installUrl: 'https://snort.social',
  },
  {
    id: 'coracle',
    name: 'Coracle',
    developer: 'Hodlbod',
    description:
      'A web client focused on communities, relays, and discovery across the network.',
    image: '',
    domain: 'coracle.social',
    github: 'https://github.com/coracle-social/coracle',
    icon: 'https://coracle.social/favicon.ico',
    category: 'Web',
    install: true,
    installUrl: 'https://coracle.social',
  },
  {
    id: 'nostrudel',
    name: 'Nostrudel',
    developer: 'hzrd149',
    description:
      'A versatile web client with lots of tools for power users and custom workflows.',
    image: '',
    domain: 'nostrudel.ninja',
    github: 'https://github.com/hzrd149/nostrudel',
    icon: 'https://nostrudel.ninja/favicon.ico',
    category: 'Web',
    install: true,
    installUrl: 'https://nostrudel.ninja',
  },
  {
    id: 'iris',
    name: 'Iris',
    developer: 'Martti Malmi',
    description: 'A decentralized social network client built on Nostr with a familiar feed.',
    image: '',
    domain: 'iris.to',
    github: 'https://github.com/irislib/iris',
    icon: 'https://iris.to/favicon.ico',
    category: 'Web',
    install: true,
    installUrl: 'https://iris.to',
  },
  {
    id: 'gossip',
    name: 'Gossip',
    developer: 'Mike Dilger',
    description: 'A desktop Nostr client written in Rust, focused on outbox relays, reliability, and speed.',
    image: '',
    domain: 'mikedilger.github.io',
    github: 'https://github.com/mikedilger/gossip',
    icon: '',
    category: 'Desktop',
    install: true,
    installUrl: 'https://github.com/mikedilger/gossip/releases',
  },
  {
    id: 'nostr-band',
    name: 'Nostr.band',
    developer: 'Nostr.band',
    description: 'Search, stats, and profiles across the Nostr network. Useful for discovery and NIP-05 inspection.',
    image: '',
    domain: 'nostr.band',
    github: 'https://github.com/nostrband',
    icon: 'https://nostr.band/favicon.ico',
    category: 'Tool',
    install: false,
  },
  {
    id: 'nos2x',
    name: 'nos2x',
    developer: 'fiatjaf',
    description:
      'A NIP-07 browser extension signer that lets web clients request signatures without exposing your private key.',
    image: '',
    domain: '',
    github: 'https://github.com/fiatjaf/nos2x',
    icon: '',
    category: 'Signer',
    install: true,
    installUrl: 'https://github.com/fiatjaf/nos2x',
  },
  {
    id: 'aegis',
    name: 'Aegis',
    developer: 'ZharlieW',
    description: 'A simple and cross-platform Nostr signer.',
    image: '',
    domain: '',
    github: 'https://github.com/ZharlieW/Aegis',
    icon: '',
    category: 'Signer',
    install: true,
    installUrl: 'https://github.com/ZharlieW/Aegis/releases',
  },
  {
    id: 'yeti',
    name: 'Yeti',
    developer: 'tyiu',
    description:
      'A Nostr event signer for iOS that keeps your private key segregated in a single, dedicated app.',
    image: '',
    domain: '',
    github: 'https://github.com/tyiu/Yeti',
    icon: '',
    category: 'Signer',
    install: true,
    installUrl: 'https://github.com/tyiu/Yeti/releases',
  },
  {
    id: 'strfry',
    name: 'strfry',
    developer: 'Doug Hoyte',
    description:
      'A high-performance Nostr relay written in C++. Widely used by major public relays including Damus and Primal.',
    image: '',
    domain: '',
    github: 'https://github.com/hoytech/strfry',
    icon: '',
    category: 'Relay',
    install: false,
  },
  {
    id: 'khatru',
    name: 'khatru',
    developer: 'fiatjaf',
    description: 'A framework for building custom Nostr relays in Go.',
    image: '',
    domain: '',
    github: 'https://github.com/fiatjaf/khatru',
    icon: '',
    category: 'Relay',
    install: false,
  },
  {
    id: '0xchat',
    name: '0xchat',
    developer: '0xchat',
    description:
      'A free and open-source private messaging client built on Nostr for encrypted NIP-17 communication.',
    image: '',
    domain: '0xchat.com',
    github: 'https://github.com/0xchat-app',
    icon: 'https://0xchat.com/favicon.ico',
    category: 'Communication',
    install: true,
    installUrl: 'https://0xchat.com',
  },
  {
    id: 'nostr-tools',
    name: 'nostr-tools',
    developer: 'nbd-wtf',
    description: 'The core library for developing Nostr clients, signers, and relay integrations in TypeScript.',
    image: '',
    domain: '',
    github: 'https://github.com/nbd-wtf/nostr-tools',
    icon: '',
    category: 'Developer',
    install: false,
  },
  {
    id: 'ndk',
    name: 'NDK',
    developer: 'nostr-dev-kit',
    description:
      'Nostr Development Kit with outbox-model support for building modern Nostr applications.',
    image: '',
    domain: '',
    github: 'https://github.com/nostr-dev-kit/ndk',
    icon: '',
    category: 'Developer',
    install: false,
  },
  {
    id: 'habla',
    name: 'Habla',
    developer: 'Habla Labs',
    description: 'A free and open-source long-form blogging platform for Nostr using NIP-23.',
    image: '',
    domain: 'habla.news',
    github: 'https://github.com/habla-labs/habla.news',
    icon: 'https://habla.news/favicon.ico',
    category: 'Publishing',
    install: true,
    installUrl: 'https://habla.news',
  },
  {
    id: 'shopstr',
    name: 'Shopstr',
    developer: 'Shopstr',
    description: 'A free and open-source peer-to-peer e-commerce marketplace built on Nostr.',
    image: '',
    domain: 'shopstr.store',
    github: 'https://github.com/shopstr-eng/shopstr',
    icon: 'https://shopstr.store/favicon.ico',
    category: 'Marketplace',
    install: true,
    installUrl: 'https://shopstr.store',
  },
];

export function normalizeAppEntry(raw: Partial<AppDirectoryEntry>): AppDirectoryEntry | null {
  const name = String(raw.name || '').trim();
  if (!name) return null;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return {
    id: String(raw.id || slug || name),
    name,
    developer: String(raw.developer || '').trim() || undefined,
    description: String(raw.description || '').trim(),
    image: String(raw.image || '').trim(),
    domain: String(raw.domain || '').trim(),
    github: String(raw.github || '').trim(),
    icon: String(raw.icon || '').trim(),
    category: String(raw.category || 'Other').trim() || 'Other',
    install:
      raw.install !== undefined
        ? Boolean(raw.install)
        : Boolean(String(raw.installUrl || '').trim()),
    installUrl: String(raw.installUrl || '').trim() || undefined,
    featured: Boolean(raw.featured),
  };
}

export const EXTERNAL_STORE_URL_KEY = 'cosanostr-apps-store-url';
export const DEFAULT_EXTERNAL_STORE_URL = 'https://hns.onl/nostr.json';

export function loadStoredApps(): AppDirectoryEntry[] | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CUSTOM_STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((item) => normalizeAppEntry(item))
      .filter((x): x is AppDirectoryEntry => Boolean(x));
  } catch {
    return null;
  }
}

export function saveStoredApps(apps: AppDirectoryEntry[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CUSTOM_STORE_KEY, JSON.stringify(apps));
  } catch {
    // ignore
  }
}

export function clearStoredApps(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(CUSTOM_STORE_KEY);
  } catch {
    // ignore
  }
}

export function getExternalStoreUrl(): string {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_EXTERNAL_STORE_URL;
    const stored = (localStorage.getItem(EXTERNAL_STORE_URL_KEY) || '').trim();
    return stored || DEFAULT_EXTERNAL_STORE_URL;
  } catch {
    return DEFAULT_EXTERNAL_STORE_URL;
  }
}

export function setExternalStoreUrl(url: string): string {
  const clean = String(url || '').trim() || DEFAULT_EXTERNAL_STORE_URL;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(EXTERNAL_STORE_URL_KEY, clean);
    }
  } catch {
    // ignore
  }
  return clean;
}

function extractCatalogArray(data: unknown): AppDirectoryEntry[] {
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? Array.isArray((data as { apps?: unknown }).apps)
        ? (data as { apps: unknown[] }).apps
        : Array.isArray((data as { store?: unknown }).store)
          ? (data as { store: unknown[] }).store
          : []
      : [];
  return rawList
    .map((item) => normalizeAppEntry(item as Partial<AppDirectoryEntry>))
    .filter((x): x is AppDirectoryEntry => Boolean(x));
}

export function exportStoreJsonString(apps: AppDirectoryEntry[]): string {
  return JSON.stringify(apps, null, 2);
}

export async function fetchStoreCatalog(options?: {
  forceRemote?: boolean;
  url?: string;
}): Promise<{ apps: AppDirectoryEntry[]; sourceUrl: string; fromRemote: boolean }> {
  const local = options?.forceRemote ? null : loadStoredApps();
  const targetUrl = (options?.url || getExternalStoreUrl()).trim() || DEFAULT_EXTERNAL_STORE_URL;
  if (local) {
    return { apps: local, sourceUrl: 'localStorage', fromRemote: false };
  }

  // 1. Try via backend / native HNS-aware catalog proxy first
  try {
    const proxyUrl = `/api/apps/catalog?url=${encodeURIComponent(targetUrl)}`;
    const res = await fetch(proxyUrl, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as unknown;
      const normalized = extractCatalogArray(data);
      if (normalized.length) {
        return { apps: normalized, sourceUrl: targetUrl, fromRemote: true };
      }
    }
  } catch {
    // fall through to direct fetch
  }

  // 2. Try direct browser fetch to external URL (e.g. https://hns.onl/nostr.json)
  try {
    const res = await fetch(targetUrl, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as unknown;
      const normalized = extractCatalogArray(data);
      if (normalized.length) {
        return { apps: normalized, sourceUrl: targetUrl, fromRemote: true };
      }
    }
  } catch {
    // fallback to bundled /apps-store.json
  }

  // 3. Bundled /apps-store.json fallback
  try {
    const res = await fetch('/apps-store.json', { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as unknown;
      const normalized = extractCatalogArray(data);
      if (normalized.length) {
        return { apps: normalized, sourceUrl: '/apps-store.json', fromRemote: false };
      }
    }
  } catch {
    // fallback to embedded catalog
  }
  return { apps: [...COSANOSTR_APPS], sourceUrl: 'embedded', fromRemote: false };
}

export function loadStarredApps(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const parsed = JSON.parse(localStorage.getItem(STAR_APPS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveStarredApps(list: string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STAR_APPS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

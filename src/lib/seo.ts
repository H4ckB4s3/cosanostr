import type { NavView, ProfileMetadata, ResolvedIdentity } from './types.ts';

export const SEO_SETTINGS_KEY = 'cosanostr-seo-settings';

export interface SeoSettings {
  siteTitle: string;
  siteDescription: string;
  keywords: string;
  canonicalOrigin: string;
  defaultOgImage: string;
  twitterHandle: string;
  allowIndexing: boolean;
}

export const DEFAULT_SEO_SETTINGS: SeoSettings = {
  siteTitle: 'Cosa Nostr — Handshake, DNS & ENS Nostr Client',
  siteDescription:
    'Decentralized Nostr client with Handshake (HNS), DNS, ENS, and NIP-05 TXT resolution, private & public follows, NIP-17/NIP-04 DMs, and Zaps.',
  keywords:
    'Nostr, Handshake, HNS, ENS, NIP-05, DNS TXT, decentralized social, NIP-17, Zaps, Lightning, Cosa Nostr',
  canonicalOrigin: 'https://cosanostr',
  defaultOgImage: '/api/og/default.png',
  twitterHandle: '',
  allowIndexing: true,
};

export function normalizeCanonicalOrigin(raw: string): string {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_SEO_SETTINGS.canonicalOrigin;
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s.replace(/^\/+/, '')}`;
}

export function loadSeoSettings(): SeoSettings {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_SEO_SETTINGS };
    const raw = localStorage.getItem(SEO_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SEO_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<SeoSettings>;
    return {
      siteTitle:
        typeof parsed.siteTitle === 'string' && parsed.siteTitle.trim()
          ? parsed.siteTitle.trim()
          : DEFAULT_SEO_SETTINGS.siteTitle,
      siteDescription:
        typeof parsed.siteDescription === 'string' && parsed.siteDescription.trim()
          ? parsed.siteDescription.trim()
          : DEFAULT_SEO_SETTINGS.siteDescription,
      keywords:
        typeof parsed.keywords === 'string'
          ? parsed.keywords.trim()
          : DEFAULT_SEO_SETTINGS.keywords,
      canonicalOrigin:
        typeof parsed.canonicalOrigin === 'string' && parsed.canonicalOrigin.trim()
          ? normalizeCanonicalOrigin(parsed.canonicalOrigin)
          : DEFAULT_SEO_SETTINGS.canonicalOrigin,
      defaultOgImage:
        typeof parsed.defaultOgImage === 'string' && parsed.defaultOgImage.trim()
          ? parsed.defaultOgImage.trim()
          : DEFAULT_SEO_SETTINGS.defaultOgImage,
      twitterHandle:
        typeof parsed.twitterHandle === 'string' ? parsed.twitterHandle.trim() : '',
      allowIndexing: parsed.allowIndexing !== false,
    };
  } catch {
    return { ...DEFAULT_SEO_SETTINGS };
  }
}

export function saveSeoSettings(next: SeoSettings): SeoSettings {
  const normalized: SeoSettings = {
    siteTitle: next.siteTitle.trim() || DEFAULT_SEO_SETTINGS.siteTitle,
    siteDescription: next.siteDescription.trim() || DEFAULT_SEO_SETTINGS.siteDescription,
    keywords: next.keywords.trim(),
    canonicalOrigin: normalizeCanonicalOrigin(next.canonicalOrigin),
    defaultOgImage: next.defaultOgImage.trim() || DEFAULT_SEO_SETTINGS.defaultOgImage,
    twitterHandle: next.twitterHandle.trim(),
    allowIndexing: next.allowIndexing !== false,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SEO_SETTINGS_KEY, JSON.stringify(normalized));
    }
  } catch {
    // ignore storage errors
  }
  return normalized;
}

export function resetSeoSettings(): SeoSettings {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(SEO_SETTINGS_KEY);
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_SEO_SETTINGS };
}

export function buildPassportOgImagePath(opts: {
  identifier: string;
  mode?: 'tld' | 'sld' | 'ens' | 'nip05' | 'npub' | 'auto';
  npub?: string | null;
  name?: string | null;
}): string {
  const params = new URLSearchParams();
  params.set('id', opts.identifier.trim() || 'cosanostr');
  params.set('type', opts.mode || 'auto');
  if (opts.npub) params.set('npub', opts.npub);
  if (opts.name) params.set('name', opts.name.slice(0, 48));
  return `/api/og/passport.png?${params.toString()}`;
}

function upsertMetaTag(attrName: 'name' | 'property', key: string, content: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  let el = document.head.querySelector(`meta[${attrName}="${key}"]`) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attrName, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function upsertCanonicalLink(href: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  let link = document.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
}

export function syncDocumentSeo(opts: {
  seo: SeoSettings;
  view: NavView;
  activeProfile: ResolvedIdentity | null;
  activeProfileMeta?: ProfileMetadata;
}): void {
  if (typeof document === 'undefined') return;
  const { seo, view, activeProfile, activeProfileMeta } = opts;
  const origin = normalizeCanonicalOrigin(seo.canonicalOrigin);
  const robotsValue = seo.allowIndexing ? 'index, follow, max-image-preview:large' : 'noindex, nofollow';

  let title = seo.siteTitle;
  let description = seo.siteDescription;
  let canonical = `${origin}/${view === 'home' ? '' : view}`;
  let ogType = 'website';
  let ogImage = /^https?:\/\//i.test(seo.defaultOgImage)
    ? seo.defaultOgImage
    : `${origin}${seo.defaultOgImage.startsWith('/') ? '' : '/'}${seo.defaultOgImage}`;

  if (view === 'profile' && activeProfile) {
    const idLabel =
      activeProfile.domain ||
      activeProfile.ensName ||
      activeProfile.nip05 ||
      activeProfile.npub ||
      activeProfile.query;
    const displayName =
      String(activeProfileMeta?.display_name || activeProfileMeta?.name || '').trim();
    title = displayName
      ? `${displayName} (${idLabel}) — Cosa Nostr Passport`
      : `${idLabel} — Cosa Nostr Passport`;
    description =
      String(activeProfileMeta?.about || '').trim().slice(0, 180) ||
      `Verified Nostr identity for ${idLabel}${activeProfile.npub ? ` (${activeProfile.npub.slice(0, 14)}…)` : ''}.`;
    ogType = 'profile';

    const isTld = activeProfile.kind === 'hns_tld' && Boolean(activeProfile.domain);
    const baseHost = origin.replace(/^https?:\/\//i, '');
    canonical = isTld
      ? `https://${activeProfile.domain}.${baseHost}/`
      : `${origin}/${encodeURIComponent(idLabel)}`;

    const passportPath = buildPassportOgImagePath({
      identifier: idLabel,
      mode: isTld
        ? 'tld'
        : activeProfile.kind === 'ens'
          ? 'ens'
          : activeProfile.kind === 'nip05'
            ? 'nip05'
            : activeProfile.kind === 'npub' || activeProfile.kind === 'nprofile'
              ? 'npub'
              : 'sld',
      npub: activeProfile.npub,
      name: displayName || undefined,
    });
    ogImage = `${origin}${passportPath}`;
  } else if (view !== 'home') {
    const labelMap: Record<NavView, string> = {
      home: 'Home',
      explore: 'Explore Private Follows',
      notifications: 'Notifications',
      messages: 'Encrypted Messages',
      following: 'Following Graph',
      bookmarks: 'Bookmarks',
      profile: 'Profile',
      apps: 'Nostr Apps Directory',
      settings: 'Settings',
    };
    title = `${labelMap[view]} — Cosa Nostr`;
  }

  document.title = title;
  upsertCanonicalLink(canonical);
  upsertMetaTag('name', 'description', description);
  if (seo.keywords) upsertMetaTag('name', 'keywords', seo.keywords);
  upsertMetaTag('name', 'robots', robotsValue);
  upsertMetaTag('property', 'og:site_name', 'Cosa Nostr');
  upsertMetaTag('property', 'og:type', ogType);
  upsertMetaTag('property', 'og:title', title);
  upsertMetaTag('property', 'og:description', description);
  upsertMetaTag('property', 'og:url', canonical);
  upsertMetaTag('property', 'og:image', ogImage);
  upsertMetaTag('name', 'twitter:card', 'summary_large_image');
  upsertMetaTag('name', 'twitter:title', title);
  upsertMetaTag('name', 'twitter:description', description);
  upsertMetaTag('name', 'twitter:image', ogImage);
  if (seo.twitterHandle) {
    upsertMetaTag('name', 'twitter:site', seo.twitterHandle);
  }
}

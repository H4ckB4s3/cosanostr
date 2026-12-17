import { nip19 } from 'nostr-tools';
import {
  DEFAULT_DNS_SERVERS,
  resolveDnsTxtServer,
  resolveEnsServer,
} from './dnsNip05.ts';

export type EntryTemplateKind = 'index' | 'sld' | 'tld';

export interface ResolvedEntryDescriptor {
  template: EntryTemplateKind;
  routeMode: 'home' | 'sld' | 'tld';
  identifier: string | null;
}

const RESERVED_SPA_SEGMENTS = new Set([
  'home',
  'explore',
  'notifications',
  'messages',
  'following',
  'bookmarks',
  'profile',
  'apps',
  'settings',
]);

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|json|webmanifest|map|txt|xml|wasm|apk)$/i;

const INTERNAL_PREFIXES = [
  '/api/',
  '/ws/',
  '/og/',
  '/assets/',
  '/img/',
  '/src/',
  '/node_modules/',
  '/@',
];

const OG_LOOKUP_CACHE = new Map<
  string,
  { npub: string | null; records: string[]; ts: number }
>();
const OG_LOOKUP_TTL_MS = 5 * 60 * 1000;

export function escapeHtmlAttr(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeOgIdentifier(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^nostr:/i, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/[\u0000-\u001f\u007f<>"'`\\\s]/g, '');
  return cleaned.slice(0, 180);
}

export function isAssetOrInternalPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (lower === '/og-default.png' || lower === '/robots.txt' || lower === '/sitemap.xml') {
    return true;
  }
  if (INTERNAL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  if (lower === '/sld.html' || lower === '/tld.html' || lower === '/index.html') {
    return false;
  }
  return STATIC_ASSET_EXT_RE.test(lower);
}

export function extractHexFromTxtRecord(rec: string): string | null {
  if (!rec) return null;
  const npubMatch =
    rec.match(/nostr\s*[:=]\s*(npub1[a-z0-9]{58,})/i) ||
    rec.match(/\b(npub1[a-z0-9]{58,})\b/i);
  if (npubMatch?.[1]) {
    try {
      const dec = nip19.decode(npubMatch[1].toLowerCase());
      if (dec.type === 'npub' && typeof dec.data === 'string') {
        return dec.data.toLowerCase();
      }
    } catch {
      // ignore invalid bech32
    }
  }
  const hexMatch = rec.match(/nostr\s*[:=]\s*([0-9a-f]{64})\b/i);
  if (hexMatch?.[1]) {
    return hexMatch[1].toLowerCase();
  }
  return null;
}

export async function quickLookupProfileForOg(
  identifier: string,
  timeoutMs = 700
): Promise<{ npub: string | null; records: string[] }> {
  const clean = sanitizeOgIdentifier(identifier).toLowerCase();
  if (!clean || clean.includes('@')) return { npub: null, records: [] };

  if (clean.startsWith('npub1')) {
    try {
      const dec = nip19.decode(clean);
      if (dec.type === 'npub') return { npub: clean, records: [] };
    } catch {
      return { npub: null, records: [] };
    }
  }

  const cached = OG_LOOKUP_CACHE.get(clean);
  if (cached && Date.now() - cached.ts < OG_LOOKUP_TTL_MS) {
    return { npub: cached.npub, records: cached.records };
  }

  const dnsServers = DEFAULT_DNS_SERVERS.slice(0, 4).map((d) => d.ip);

  const lookupPromise = (async (): Promise<{ npub: string | null; records: string[] }> => {
    try {
      if (clean.endsWith('.eth')) {
        const ens = await resolveEnsServer(clean, dnsServers);
        const recs = ens.dnsTxtRecords || [];
        if (ens.nostrPubkey) {
          if (ens.nostrPubkey.toLowerCase().startsWith('npub1')) {
            return { npub: ens.nostrPubkey.toLowerCase(), records: recs };
          }
          if (/^[0-9a-f]{64}$/i.test(ens.nostrPubkey)) {
            return { npub: nip19.npubEncode(ens.nostrPubkey.toLowerCase()), records: recs };
          }
        }
        for (const rec of recs) {
          const hex = extractHexFromTxtRecord(rec);
          if (hex) return { npub: nip19.npubEncode(hex), records: recs };
        }
        return { npub: null, records: recs };
      }

      const txt = await resolveDnsTxtServer(clean, dnsServers, {
        fallbackDoh: false,
        dnssec: false,
      });
      const records = txt.records || [];
      for (const rec of records) {
        const hex = extractHexFromTxtRecord(rec);
        if (hex) return { npub: nip19.npubEncode(hex), records };
      }
      return { npub: null, records };
    } catch {
      return { npub: null, records: [] };
    }
  })();

  const timeoutPromise = new Promise<{ npub: string | null; records: string[] }>((resolve) => {
    setTimeout(() => resolve({ npub: null, records: [] }), timeoutMs);
  });

  const result = await Promise.race([lookupPromise, timeoutPromise]);
  if (result.npub || result.records.length) {
    OG_LOOKUP_CACHE.set(clean, { npub: result.npub, records: result.records, ts: Date.now() });
  }
  return result;
}

export async function quickLookupNpubForOg(
  identifier: string,
  timeoutMs = 700
): Promise<string | null> {
  const res = await quickLookupProfileForOg(identifier, timeoutMs);
  return res.npub;
}

export function resolveEntryDescriptor(opts: {
  hostname: string;
  pathname: string;
  queryDomain?: string;
  queryId?: string;
  headerTarget?: string;
}): ResolvedEntryDescriptor {
  const host = String(opts.hostname || '').toLowerCase().split(':')[0];
  const rawPath = String(opts.pathname || '/');
  const trimmedPath = rawPath.replace(/^\/+|\/+$/g, '');
  let decodedPath = trimmedPath;
  try {
    decodedPath = trimmedPath ? decodeURIComponent(trimmedPath) : '';
  } catch {
    decodedPath = trimmedPath;
  }
  const lowerPath = decodedPath.toLowerCase();
  const explicitTarget = sanitizeOgIdentifier(
    opts.headerTarget || opts.queryDomain || opts.queryId || ''
  );

  // 1. Subdomain routing: hnstld.cosanostr -> tld.html
  if (host.endsWith('.cosanostr') && host.length > '.cosanostr'.length) {
    const sub = sanitizeOgIdentifier(host.slice(0, -'.cosanostr'.length));
    return {
      template: 'tld',
      routeMode: 'tld',
      identifier: explicitTarget || sub || null,
    };
  }

  // 2. Explicit tld.html entry
  if (lowerPath === 'tld.html' || lowerPath.endsWith('/tld.html')) {
    return {
      template: 'tld',
      routeMode: 'tld',
      identifier: explicitTarget || null,
    };
  }

  // 3. Explicit sld.html entry
  if (lowerPath === 'sld.html' || lowerPath.endsWith('/sld.html')) {
    return {
      template: 'sld',
      routeMode: 'sld',
      identifier: explicitTarget || null,
    };
  }

  // 4. Root or index.html
  if (!decodedPath || lowerPath === 'index.html' || lowerPath.endsWith('/index.html')) {
    if (explicitTarget) {
      const hasDotOrAt = explicitTarget.includes('.') || explicitTarget.includes('@');
      return {
        template: hasDotOrAt ? 'sld' : 'tld',
        routeMode: hasDotOrAt ? 'sld' : 'tld',
        identifier: explicitTarget,
      };
    }
    return {
      template: 'index',
      routeMode: 'home',
      identifier: null,
    };
  }

  // 5. /cosanostr/<target>
  if (lowerPath.startsWith('cosanostr/')) {
    const target = sanitizeOgIdentifier(decodedPath.slice('cosanostr/'.length));
    if (!target) {
      return { template: 'index', routeMode: 'home', identifier: null };
    }
    const isSld = target.includes('.') || target.includes('@');
    return {
      template: isSld ? 'sld' : 'tld',
      routeMode: isSld ? 'sld' : 'tld',
      identifier: target,
    };
  }

  // 6. Reserved SPA view paths (/explore, /settings, etc.)
  if (RESERVED_SPA_SEGMENTS.has(lowerPath)) {
    return {
      template: 'index',
      routeMode: 'home',
      identifier: null,
    };
  }

  // 7. Direct domain or HNS TLD path (/domain.com, /vitalik.eth, /hnstld)
  const target = sanitizeOgIdentifier(decodedPath);
  if (target && !target.includes('/')) {
    const isSld =
      target.includes('.') || target.includes('@') || target.toLowerCase().startsWith('npub1');
    return {
      template: isSld ? 'sld' : 'tld',
      routeMode: isSld ? 'sld' : 'tld',
      identifier: target,
    };
  }

  return {
    template: 'index',
    routeMode: 'home',
    identifier: null,
  };
}

export function injectSeoAndOgHtml(
  html: string,
  opts: {
    origin: string;
    descriptor: ResolvedEntryDescriptor;
    npub?: string | null;
    txtRecords?: string[];
    siteTitle?: string;
    siteDescription?: string;
  }
): string {
  const cleanOrigin = opts.origin.replace(/\/+$/, '') || 'https://cosanostr';
  const id = opts.descriptor.identifier;
  const routeMode = opts.descriptor.routeMode;

  let pageTitle = opts.siteTitle || 'Cosa Nostr — Handshake, DNS & ENS Nostr Client';
  let pageDesc =
    opts.siteDescription ||
    'Decentralized Nostr client with Handshake (HNS), DNS, ENS, and NIP-05 TXT resolution, private & public follows, NIP-17/NIP-04 DMs, and Zaps.';
  let ogTitle = pageTitle;
  let ogDesc = pageDesc;
  let ogType = 'website';
  let canonicalUrl = `${cleanOrigin}/`;
  let ogImageUrl = `${cleanOrigin}/api/og/default.png`;
  let ogImageAlt = 'Cosa Nostr — Decentralized Nostr client';
  let jsonLd: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: 'Cosa Nostr',
    url: canonicalUrl,
    applicationCategory: 'SocialNetworkingApplication',
    operatingSystem: 'Web, Android',
    description: pageDesc,
  };

  if (id) {
    const isTld = routeMode === 'tld';
    const passportType = isTld
      ? 'tld'
      : id.toLowerCase().endsWith('.eth')
        ? 'ens'
        : id.includes('@')
          ? 'nip05'
          : id.toLowerCase().startsWith('npub1')
            ? 'npub'
            : 'sld';

    pageTitle = `${id} | Cosa Nostr`;
    pageDesc = opts.npub || `${id} on Cosa Nostr`;
    ogTitle = id;
    ogDesc = opts.npub || '';

    ogType = 'profile';
    canonicalUrl = isTld
      ? `https://${id.replace(/\.cosanostr$/i, '')}.cosanostr/`
      : `${cleanOrigin}/${encodeURIComponent(id)}`;

    const ogParams = new URLSearchParams({
      id,
      type: passportType,
    });
    if (opts.npub) ogParams.set('npub', opts.npub);
    ogImageUrl = `${cleanOrigin}/api/og/passport.png?${ogParams.toString()}`;
    ogImageAlt = id;

    jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      name: pageTitle,
      url: canonicalUrl,
      description: pageDesc,
      mainEntity: {
        '@type': 'Person',
        name: id,
        identifier: opts.npub || id,
        url: canonicalUrl,
      },
    };
  }

  let out = html;

  const upsertMeta = (attrName: 'name' | 'property', key: string, content: string) => {
    const escaped = escapeHtmlAttr(content);
    const re = new RegExp(
      `<meta\\s+[^>]*${attrName}=["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
      'i'
    );
    const tag = `<meta ${attrName}="${key}" content="${escaped}" />`;
    if (re.test(out)) {
      out = out.replace(re, tag);
    } else {
      out = out.replace('</head>', `    ${tag}\n  </head>`);
    }
  };

  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(pageTitle)}</title>`);

  const canonicalTag = `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`;
  if (/<link\s+[^>]*rel=["']canonical["'][^>]*>/i.test(out)) {
    out = out.replace(/<link\s+[^>]*rel=["']canonical["'][^>]*>/i, canonicalTag);
  } else {
    out = out.replace('</head>', `    ${canonicalTag}\n  </head>`);
  }

  upsertMeta('name', 'cosanostr:route-mode', routeMode);
  upsertMeta('name', 'cosanostr:route-target', id || '');
  upsertMeta('name', 'cosanostr:route-npub', id && opts.npub ? opts.npub : '');
  const serializedTxt =
    id && Array.isArray(opts.txtRecords) && opts.txtRecords.length
      ? JSON.stringify(opts.txtRecords.slice(0, 24)).slice(0, 2048)
      : '';
  upsertMeta('name', 'cosanostr:route-txt', serializedTxt);
  upsertMeta('name', 'description', pageDesc);
  upsertMeta('property', 'og:site_name', 'Cosa Nostr');
  upsertMeta('property', 'og:type', ogType);
  upsertMeta('property', 'og:title', ogTitle);
  upsertMeta('property', 'og:description', ogDesc);
  upsertMeta('property', 'og:url', canonicalUrl);
  upsertMeta('property', 'og:image', ogImageUrl);
  upsertMeta('property', 'og:image:type', 'image/png');
  upsertMeta('property', 'og:image:width', '1200');
  upsertMeta('property', 'og:image:height', '630');
  upsertMeta('property', 'og:image:alt', ogImageAlt);
  upsertMeta('name', 'twitter:card', 'summary_large_image');
  upsertMeta('name', 'twitter:title', ogTitle);
  upsertMeta('name', 'twitter:description', ogDesc);
  upsertMeta('name', 'twitter:image', ogImageUrl);

  const safeJsonLd = JSON.stringify(jsonLd).replace(/</g, '\\u003c');
  const ldScript = `<script type="application/ld+json">${safeJsonLd}</script>`;
  if (/<script\s+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i.test(out)) {
    out = out.replace(
      /<script\s+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i,
      ldScript
    );
  } else {
    out = out.replace('</head>', `    ${ldScript}\n  </head>`);
  }

  return out;
}

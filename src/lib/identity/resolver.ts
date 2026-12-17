import {
  decodeNip19Entity,
  hexToNpub,
  npubToHex,
} from '../nostr/crypto.ts';
import { nativeApiFetch } from '../native/androidBridge.ts';
import type {
  DnsServerConfig,
  IdentityKind,
  NavView,
  ResolvedIdentity,
  ResolverSettings,
  TxtProfileFields,
} from '../types.ts';

export const DEFAULT_DOH_TEMPLATE = 'https://api.web3dns.net/?name=';
const LEGACY_DEFAULT_DOH_TEMPLATE =
  'https://api.web3dns.net/?name=${encodeURIComponent(domain)}&type=TXT&_=${cacheBuster}';
const BARE_DEFAULT_DOH_TEMPLATE = 'https://api.web3dns.net/';

export function buildDohTxtUrl(baseOrTemplate: string, domain: string): string {
  const cleanDomain = domain.trim().replace(/\.$/, '');
  const cb = String(Date.now());
  const raw = (baseOrTemplate || '').trim() || DEFAULT_DOH_TEMPLATE;
  if (raw.includes('${')) {
    const substituted = raw
      .replace('${encodeURIComponent(domain)}', encodeURIComponent(cleanDomain))
      .replace('${cacheBuster}', cb)
      .replace('${domain}', encodeURIComponent(cleanDomain));
    if (/^https?:\/\//i.test(substituted)) return substituted;
  }
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}`;
  try {
    const u = new URL(withProto);
    u.searchParams.set('name', cleanDomain);
    u.searchParams.set('type', 'TXT');
    u.searchParams.set('_', cb);
    return u.toString();
  } catch {
    return `https://api.web3dns.net/?name=${encodeURIComponent(cleanDomain)}&type=TXT&_=${cb}`;
  }
}

export const DEFAULT_DNS_SERVERS: DnsServerConfig[] = [
  { ip: '82.68.70.162', label: 'James Stevens Primary (HNS/DNS/ENS)' },
  { ip: '82.68.70.163', label: 'James Stevens Secondary (HNS/DNS/ENS)' },
  { ip: '51.24.7.1', label: 'EasyHNS (HNS/DNS)' },
  { ip: '127.0.0.1:5350', label: 'Local Handshake / letsdane (127.0.0.1:5350)' },
  { ip: '127.0.0.1', label: 'Local Resolver (127.0.0.1:53)' },
  { ip: '9.9.9.9', label: 'Quad9 (DNS)' },
  { ip: '1.1.1.1', label: 'Cloudflare (DNS)' },
];

export const RESOLVER_SETTINGS_KEY = 'cosanostr-resolver-settings';

export const DEFAULT_RESOLVER_SETTINGS: ResolverSettings = {
  activeDnsIp: '82.68.70.162',
  dnssecEnabled: false,
  useCustomDnsForRelays: false,
  allowLocalDns: true,
  dohFallbackEnabled: false,
};

export const TXT_CACHE_TTL_MS = 5 * 60 * 1000;
export const RESOLVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const ICANN_COMMON_TLDS = new Set([
  'com', 'org', 'net', 'io', 'dev', 'app', 'co', 'ai', 'xyz', 'me', 'info',
  'biz', 'edu', 'gov', 'uk', 'de', 'fr', 'nl', 'be', 'it', 'es', 'pt', 'ch',
  'at', 'ca', 'au', 'jp', 'br', 'social', 'network', 'cloud', 'tech', 'site',
  'online', 'store', 'blog', 'news', 'fm', 'tv', 'cc', 'gg', 'to', 'club',
  'ninja', 'pub', 'lol', 'mom', 'pages', 'space', 'world', 'pro', 'live',
]);

const RESERVED_SPA_ROUTES = new Set<NavView>([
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

const SOCIAL_SPECS: Record<
  string,
  { label: string; toHref: (val: string) => string }
> = {
  x: { label: 'X', toHref: (v) => sanitizeSocialUrl(v, 'https://x.com/') },
  twitter: { label: 'X', toHref: (v) => sanitizeSocialUrl(v, 'https://x.com/') },
  tg: { label: 'Telegram', toHref: (v) => sanitizeSocialUrl(v, 'https://t.me/') },
  gh: { label: 'GitHub', toHref: (v) => sanitizeSocialUrl(v, 'https://github.com/') },
  mail: { label: 'Email', toHref: (v) => `mailto:${v.replace(/^mailto:/i, '')}` },
  wa: { label: 'WhatsApp', toHref: (v) => sanitizeSocialUrl(v, 'https://wa.me/') },
  sn: { label: 'Signal', toHref: (v) => sanitizeSocialUrl(v, 'https://signal.me/#p/') },
  signal: { label: 'Signal', toHref: (v) => sanitizeSocialUrl(v, 'https://signal.me/#p/') },
  url: { label: 'Website', toHref: (v) => sanitizeExternalHttpUrl(v) },
  ig: { label: 'Instagram', toHref: (v) => sanitizeSocialUrl(v, 'https://instagram.com/') },
  yt: { label: 'YouTube', toHref: (v) => sanitizeSocialUrl(v, 'https://youtube.com/') },
  bsky: { label: 'Bluesky', toHref: (v) => sanitizeSocialUrl(v, 'https://bsky.app/profile/') },
  fb: { label: 'Facebook', toHref: (v) => sanitizeSocialUrl(v, 'https://facebook.com/') },
  matrix: { label: 'Matrix', toHref: (v) => sanitizeSocialUrl(v, 'https://matrix.to/#/') },
  simplex: { label: 'SimpleX', toHref: (v) => sanitizeExternalHttpUrl(v) },
  rumble: { label: 'Rumble', toHref: (v) => sanitizeSocialUrl(v, 'https://rumble.com/') },
  onion: { label: 'Onion', toHref: (v) => sanitizeExternalHttpUrl(v) },
  tel: { label: 'Phone', toHref: (v) => `tel:${v.replace(/^tel:/i, '').trim()}` },
  phone: { label: 'Phone', toHref: (v) => `tel:${v.replace(/^tel:/i, '').trim()}` },
};

const WALLET_LABELS: Record<string, string> = {
  btc: 'BTC',
  ln: 'LN',
  eth: 'ETH',
  hns: 'HNS',
  xmr: 'XMR',
  zec: 'ZEC',
  bat: 'BAT',
  sol: 'SOL',
  ada: 'ADA',
  dot: 'DOT',
  ltc: 'LTC',
  doge: 'DOGE',
  usdt: 'USDT',
  usdc: 'USDC',
  usde: 'USDE',
  dai: 'DAI',
  bnb: 'BNB',
  avax: 'AVAX',
  trx: 'TRX',
  ton: 'TON',
  sui: 'SUI',
  atom: 'ATOM',
  link: 'LINK',
  chainlink: 'LINK',
  near: 'NEAR',
  fil: 'FIL',
  bch: 'BCH',
  hbar: 'HBAR',
  icp: 'ICP',
  pol: 'POL',
  op: 'OP',
  xlm: 'XLM',
  xrp: 'XRP',
  aave: 'AAVE',
  uni: 'UNI',
  vet: 'VET',
  kas: 'KAS',
  tia: 'TIA',
  jup: 'JUP',
  tao: 'TAO',
  pepe: 'PEPE',
  etc: 'ETC',
  cro: 'CRO',
  shib: 'SHIB',
  ena: 'ENA',
  render: 'RENDER',
  hype: 'HYPE',
  okb: 'OKB',
  bgb: 'BGB',
  leo: 'LEO',
  mnt: 'MNT',
  om: 'OM',
  ondo: 'ONDO',
  pi: 'PI',
  tel: 'TEL',
  bmos: 'BMOS',
};

export function isValidLightningAddress(raw: string): boolean {
  const s = String(raw || '').trim();
  if (!s || s.length > 320) return false;
  if (/^lnurl1[ac-hj-np-z02-9]{20,}$/i.test(s)) return true;
  if (/^lno1[ac-hj-np-z02-9]{20,}$/i.test(s)) return true;
  const atIdx = s.indexOf('@');
  if (atIdx <= 0 || atIdx !== s.lastIndexOf('@')) return false;
  const user = s.slice(0, atIdx);
  const host = s.slice(atIdx + 1).replace(/\.$/, '');
  if (!/^[a-z0-9._+-]+$/i.test(user)) return false;
  if (!host || host.length > 253 || host.includes('..')) return false;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host)) return false;
  return true;
}

export function extractExternalHttpLinks(text: string): string[] {
  const matches = String(text || '').match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  const out: string[] = [];
  for (const m of matches) {
    const cleaned = m.replace(/[),.;:!?]+$/, '');
    const safe = sanitizeExternalHttpUrl(cleaned);
    if (safe) out.push(safe);
  }
  return out;
}

export function sanitizeExternalHttpUrl(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(javascript|data|vbscript|file):/i.test(s)) return '';
  const withProto = /^https?:\/\//i.test(s)
    ? s
    : `https://${s.replace(/^\/+/, '')}`;
  try {
    const u = new URL(withProto);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.toString();
    }
  } catch {
    // ignore
  }
  return '';
}

function sanitizeSocialUrl(raw: string, base: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return sanitizeExternalHttpUrl(s);
  if (/^(javascript|data|vbscript):/i.test(s)) return '';
  const cleanHandle = s.replace(/^@+/, '').replace(/^\/+/, '');
  return sanitizeExternalHttpUrl(base + cleanHandle);
}

export function extractNpubFromTxt(rec: string): string | null {
  if (!rec) return null;
  const m =
    rec.match(/nostr\s*[:=]\s*(npub1[a-z0-9]+)/i) ||
    rec.match(/^(npub1[a-z0-9]{58,})$/i) ||
    rec.match(/\b(npub1[a-z0-9]{58,})\b/i);
  if (!m) return null;
  const npub = m[1].toLowerCase();
  return npubToHex(npub) ? npub : null;
}

export function extractHexFromNostrTxt(rec: string): string | null {
  const npub = extractNpubFromTxt(rec);
  if (npub) return npubToHex(npub);
  const m = rec.match(/nostr\s*[:=]\s*([0-9a-f]{64})\b/i);
  if (m) return m[1].toLowerCase();
  return null;
}

export function getRecordValue(records: string[], prefix: string): string | null {
  const lowerPrefix = prefix.toLowerCase();
  for (const r of records) {
    const m = r.match(/^([a-z0-9_.-]+)\s*[:=]\s*(.+)$/i);
    if (m && m[1].toLowerCase() === lowerPrefix) {
      return m[2].trim();
    }
  }
  return null;
}

export function parseTxtProfileFields(records: string[]): TxtProfileFields {
  const pfpRaw = getRecordValue(records, 'pfp');
  const pfp = pfpRaw ? sanitizeExternalHttpUrl(pfpRaw) : undefined;
  const bgRaw = getRecordValue(records, 'bg');
  const bg = bgRaw ? sanitizeExternalHttpUrl(bgRaw) : undefined;
  const lnRaw = getRecordValue(records, 'ln');
  const ln = lnRaw ? lnRaw.trim() : undefined;

  const socials: TxtProfileFields['socials'] = [];
  const wallets: TxtProfileFields['wallets'] = [];
  const seenSocial = new Set<string>();
  const seenWallet = new Set<string>();

  for (const rec of records) {
    const m = rec.match(/^([a-z0-9_.-]+)\s*[:=]\s*(.+)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (!value) continue;

    if (SOCIAL_SPECS[key] && !seenSocial.has(key)) {
      const href = SOCIAL_SPECS[key].toHref(value);
      if (href) {
        seenSocial.add(key);
        socials.push({ key, label: SOCIAL_SPECS[key].label, value, href });
      }
      continue;
    }

    if (WALLET_LABELS[key] && !seenWallet.has(key)) {
      seenWallet.add(key);
      wallets.push({ key, label: WALLET_LABELS[key], value });
    }
  }

  return { pfp, bg, ln, socials, wallets, rawRecords: records };
}

export function classifyIdentifier(rawInput: string): {
  kind: IdentityKind;
  normalized: string;
  domain?: string;
  user?: string;
} {
  let raw = String(rawInput || '').trim();
  // Support `cosanostr/sld.tld` or `/cosanostr/sld.tld` syntax anywhere
  const cosanostrPathMatch = raw.match(/^(?:https?:\/\/)?(?:[^/]+\/)?cosanostr\/(.+)$/i);
  if (cosanostrPathMatch && cosanostrPathMatch[1]) {
    raw = cosanostrPathMatch[1].replace(/^\/+|\/+$/g, '');
  }

  const lower = raw.toLowerCase();

  if (/^[0-9a-f]{64}$/.test(lower)) {
    return { kind: 'hex', normalized: lower };
  }
  if (lower.startsWith('nostr:')) {
    return classifyIdentifier(raw.slice(6));
  }
  if (lower.startsWith('npub1')) return { kind: 'npub', normalized: lower };
  if (lower.startsWith('nprofile1')) return { kind: 'nprofile', normalized: lower };
  if (lower.startsWith('nevent1')) return { kind: 'nevent', normalized: lower };
  if (lower.startsWith('note1')) return { kind: 'note', normalized: lower };

  if (raw.includes('@')) {
    const at = raw.lastIndexOf('@');
    const user = raw.slice(0, at).trim().toLowerCase();
    let host = raw.slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
    if (host.endsWith('.cosanostr') && host.length > '.cosanostr'.length) {
      host = host.slice(0, -'.cosanostr'.length);
    }
    return { kind: 'nip05', normalized: `${user}@${host}`, user, domain: host };
  }

  const host = lower.replace(/^https?:\/\//, '').split('/')[0].replace(/\.$/, '');
  if (host.endsWith('.cosanostr') && host.length > '.cosanostr'.length) {
    const stripped = host.slice(0, -'.cosanostr'.length);
    return classifyIdentifier(stripped);
  }
  if (host.endsWith('.eth')) {
    return { kind: 'ens', normalized: host, domain: host };
  }
  if (!host.includes('.')) {
    return { kind: 'hns_tld', normalized: host, domain: host };
  }
  const tld = host.split('.').pop() || '';
  if (!ICANN_COMMON_TLDS.has(tld) && tld.length >= 2) {
    return { kind: 'hns_sld', normalized: host, domain: host };
  }
  return { kind: 'icann', normalized: host, domain: host };
}

export function extractRouteTarget(loc: {
  hostname: string;
  pathname: string;
  search: string;
  hash: string;
  metaTarget?: string;
}): { identifier?: string; view?: NavView; tag?: string } {
  const host = String(loc.hostname || '').toLowerCase().split(':')[0];
  const params = new URLSearchParams(loc.search || '');
  const rawPath = String(loc.pathname || '').replace(/^\/+|\/+$/g, '');
  let decodedPath = rawPath;
  try {
    decodedPath = rawPath ? decodeURIComponent(rawPath) : '';
  } catch {
    decodedPath = rawPath;
  }
  const hash = String(loc.hash || '').replace(/^#/, '');

  // 1. Subdomain routing: hnstld.cosanostr / sld.tld.cosanostr / name.eth.cosanostr
  if (host.endsWith('.cosanostr') && host.length > '.cosanostr'.length) {
    return { identifier: host.slice(0, -'.cosanostr'.length) };
  }

  // 2. Explicit query parameters
  const qp = params.get('id') || params.get('npub') || params.get('domain');
  if (qp && qp.trim()) {
    return { identifier: qp.trim() };
  }

  // 3. Server-injected meta route target (for Nginx rewrites to sld.html / tld.html)
  if (loc.metaTarget && loc.metaTarget.trim()) {
    return { identifier: loc.metaTarget.trim() };
  }

  // 4. Hash identifier
  if (hash) {
    return { identifier: decodeURIComponent(hash) };
  }

  // 5. Path routing: /cosanostr/sld.tld or /sld.tld
  if (decodedPath) {
    const lower = decodedPath.toLowerCase();
    if (
      lower === 'index.html' ||
      lower.endsWith('/index.html') ||
      lower === 'sld.html' ||
      lower.endsWith('/sld.html') ||
      lower === 'tld.html' ||
      lower.endsWith('/tld.html')
    ) {
      return {};
    }
    if (lower.startsWith('cosanostr/')) {
      const target = decodedPath.slice('cosanostr/'.length).replace(/^\/+|\/+$/g, '');
      if (target) return { identifier: target };
      return {};
    }
    if (RESERVED_SPA_ROUTES.has(lower as NavView)) {
      const qTag = params.get('tag')?.trim().replace(/^#/, '').toLowerCase();
      return qTag && lower === 'explore'
        ? { view: 'explore', tag: qTag }
        : { view: lower as NavView };
    }
    return { identifier: decodedPath };
  }

  return {};
}

export function isSubdomainCosanostrHost(hostname: string): boolean {
  const host = String(hostname || '').toLowerCase().split(':')[0];
  return host.endsWith('.cosanostr') && host.length > '.cosanostr'.length;
}

export function getApexOriginFromLocation(loc?: {
  protocol?: string;
  port?: string;
}): string {
  const proto = loc?.protocol === 'http:' ? 'http:' : 'https:';
  const port = loc?.port ? `:${loc.port}` : '';
  return `${proto}//cosanostr${port}`;
}

export function buildApexSearchUrl(
  rawQuery: string,
  apexOrigin = 'https://cosanostr'
): string {
  const base = String(apexOrigin || 'https://cosanostr').trim().replace(/\/+$/, '');
  let clean = String(rawQuery || '').trim();
  if (!clean) return `${base}/`;
  if (clean.startsWith('#')) {
    const tag = clean.slice(1).trim().toLowerCase();
    return tag ? `${base}/explore?tag=${encodeURIComponent(tag)}` : `${base}/explore`;
  }
  const cosanostrPrefix = clean.match(/^(?:https?:\/\/)?(?:[^/]+\/)?cosanostr\/(.+)$/i);
  if (cosanostrPrefix?.[1]) {
    clean = cosanostrPrefix[1].replace(/^\/+|\/+$/g, '');
  }
  clean = clean.replace(/^\/+|\/+$/g, '');
  return `${base}/${encodeURIComponent(clean)}`;
}

export function buildApexTabUrl(
  view: NavView,
  apexOrigin = 'https://cosanostr'
): string {
  const base = String(apexOrigin || 'https://cosanostr').trim().replace(/\/+$/, '');
  return view === 'home' ? `${base}/` : `${base}/${view}`;
}

export function buildShareableProfileUrl(
  identity: Pick<ResolvedIdentity, 'kind' | 'domain' | 'ensName' | 'nip05' | 'npub'>,
  canonicalOrigin = 'https://cosanostr'
): string {
  const cleanOrigin = String(canonicalOrigin || 'https://cosanostr')
    .trim()
    .replace(/\/+$/, '');
  const withProto = /^https?:\/\//i.test(cleanOrigin)
    ? cleanOrigin
    : `https://${cleanOrigin}`;

  let proto = 'https:';
  let baseHost = 'cosanostr';
  try {
    const u = new URL(withProto);
    proto = u.protocol;
    baseHost = u.host;
  } catch {
    // keep defaults
  }

  // Normalize *.cosanostr down to apex cosanostr when building share links
  const lowerHost = baseHost.toLowerCase();
  const apexHost = lowerHost.endsWith('.cosanostr') ? 'cosanostr' : baseHost;

  const domain = (identity.domain || identity.ensName || '').trim();
  if (domain) {
    if (identity.kind === 'hns_tld' || !domain.includes('.')) {
      return `${proto}//${domain.replace(/\.cosanostr$/i, '')}.${apexHost}`;
    }
    return `${proto}//${apexHost}/${domain}`;
  }
  if (identity.nip05) {
    return `${proto}//${apexHost}/${identity.nip05}`;
  }
  if (identity.npub) {
    return `${proto}//${apexHost}/${identity.npub}`;
  }
  return `${proto}//${apexHost}/`;
}

// ---------- Caching ----------
const memoryTxtCache = new Map<string, { records: string[]; ts: number }>();
const memoryIdentityCache = new Map<string, ResolvedIdentity>();
const bypassTxtCacheDomains = new Set<string>();

export function clearResolverCaches(): void {
  memoryTxtCache.clear();
  memoryIdentityCache.clear();
}

export function clearDomainCache(domainOrId: string): void {
  const clean = domainOrId.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  const domain = clean.includes('@') ? clean.split('@').pop() || clean : clean;
  memoryTxtCache.delete(domain);
  if (domain) bypassTxtCacheDomains.add(domain);
  for (const key of Array.from(memoryIdentityCache.keys())) {
    if (key.includes(clean) || key.includes(domain)) {
      memoryIdentityCache.delete(key);
    }
  }
}

export function buildBootstrapIdentityFromSsr(opts: {
  identifier: string;
  npub: string;
  txtRecords?: string[];
}): ResolvedIdentity | null {
  const query = String(opts.identifier || '').trim();
  const rawNpub = String(opts.npub || '').trim().toLowerCase();
  if (!query || !rawNpub) return null;

  const hex = npubToHex(rawNpub);
  const canonicalNpub = hex ? hexToNpub(hex) : null;
  if (!hex || !canonicalNpub) return null;

  const classified = classifyIdentifier(query);
  const records = Array.isArray(opts.txtRecords)
    ? opts.txtRecords.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
    : [];
  const txtFields = parseTxtProfileFields(records);
  const domain = classified.domain || (classified.kind === 'npub' || classified.kind === 'nprofile' || classified.kind === 'hex' ? null : classified.normalized);
  const ensName = classified.kind === 'ens' ? domain : null;
  const nip05 = classified.kind === 'nip05' ? classified.normalized : null;

  if (domain && records.length) {
    memoryTxtCache.set(domain.toLowerCase(), { records, ts: Date.now() });
  }

  const verificationStatus: ResolvedIdentity['verificationStatus'] =
    classified.kind === 'ens'
      ? 'verified_ens_txt'
      : classified.kind === 'nip05'
        ? 'verified_nip05'
        : classified.kind === 'npub' || classified.kind === 'nprofile' || classified.kind === 'hex'
          ? 'claimed_unverified'
          : 'verified_dns_txt';

  const verificationDetail =
    verificationStatus === 'verified_ens_txt'
      ? `Verified via ENS (${domain})`
      : verificationStatus === 'verified_nip05'
        ? `Verified via NIP-05 (${nip05})`
        : verificationStatus === 'claimed_unverified'
          ? 'Direct Nostr public key'
          : `Verified via ${
              classified.kind === 'hns_tld'
                ? 'Handshake TLD'
                : classified.kind === 'hns_sld'
                  ? 'Handshake SLD'
                  : 'DNS'
            } TXT record (${domain})`;

  const identity: ResolvedIdentity = {
    query,
    kind: classified.kind,
    npub: canonicalNpub,
    hex,
    domain,
    nip05,
    ensName,
    verificationStatus,
    verificationDetail,
    relays: [],
    txtFields,
    cachedAt: Date.now(),
  };

  if (records.length || verificationStatus === 'claimed_unverified') {
    memoryIdentityCache.set(`${classified.kind}:${classified.normalized}`, identity);
  }
  return identity;
}

export function getCachedTxtRecords(domain: string): string[] | null {
  const hit = memoryTxtCache.get(domain.toLowerCase());
  if (hit && Date.now() - hit.ts < TXT_CACHE_TTL_MS) return hit.records;
  return null;
}

export function loadVerifiedIdentities(): Record<
  string,
  { domain?: string | null; nip05?: string | null; ens?: string | null; verifiedAt?: number }
> {
  try {
    if (typeof localStorage === 'undefined') return {};
    return JSON.parse(localStorage.getItem('cosanostr-verified-ids') || '{}') || {};
  } catch {
    return {};
  }
}

export function saveVerifiedIdentity(
  npub: string,
  patch: { domain?: string | null; nip05?: string | null; ens?: string | null }
): void {
  if (!npub || typeof localStorage === 'undefined') return;
  const all = loadVerifiedIdentities();
  const key = npub.toLowerCase();
  all[key] = { ...(all[key] || {}), ...patch, verifiedAt: Date.now() };
  memoryIdentityCache.delete(`npub:${key}`);
  try {
    localStorage.setItem('cosanostr-verified-ids', JSON.stringify(all));
  } catch {
    // ignore
  }
}

export function getVerifiedIdentity(npub: string) {
  if (!npub) return {};
  return loadVerifiedIdentities()[npub.toLowerCase()] || {};
}

export function getDnsServers(): DnsServerConfig[] {
  try {
    if (typeof localStorage === 'undefined') return [...DEFAULT_DNS_SERVERS];
    const parsed = JSON.parse(localStorage.getItem('cosanostr-dns') || 'null');
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {
    // ignore
  }
  return [...DEFAULT_DNS_SERVERS];
}

export function getResolverSettings(): ResolverSettings {
  const servers = getDnsServers();
  const fallbackIp = servers[0]?.ip || DEFAULT_RESOLVER_SETTINGS.activeDnsIp;
  try {
    if (typeof localStorage === 'undefined') {
      return { ...DEFAULT_RESOLVER_SETTINGS, activeDnsIp: fallbackIp };
    }
    const raw = localStorage.getItem(RESOLVER_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_RESOLVER_SETTINGS, activeDnsIp: fallbackIp };
    const parsed = JSON.parse(raw) as Partial<ResolverSettings>;
    return {
      activeDnsIp:
        typeof parsed.activeDnsIp === 'string' && parsed.activeDnsIp.trim()
          ? parsed.activeDnsIp.trim()
          : fallbackIp,
      dnssecEnabled: Boolean(parsed.dnssecEnabled),
      useCustomDnsForRelays: Boolean(parsed.useCustomDnsForRelays),
      allowLocalDns: parsed.allowLocalDns !== false,
      dohFallbackEnabled: Boolean(parsed.dohFallbackEnabled),
    };
  } catch {
    return { ...DEFAULT_RESOLVER_SETTINGS, activeDnsIp: fallbackIp };
  }
}

export function saveResolverSettings(next: ResolverSettings): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RESOLVER_SETTINGS_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore
  }
  clearResolverCaches();
}

export function getActiveDnsServers(): DnsServerConfig[] {
  const list = getDnsServers();
  const activeIp = getResolverSettings().activeDnsIp;
  if (!activeIp) return list;
  const idx = list.findIndex((d) => d.ip === activeIp);
  if (idx === 0) return list;
  if (idx > 0) {
    const selected = list[idx];
    return [selected, ...list.slice(0, idx), ...list.slice(idx + 1)];
  }
  return [{ ip: activeIp, label: `Active DNS (${activeIp})` }, ...list];
}

export function getDohTemplate(): string {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_DOH_TEMPLATE;
    const stored = (localStorage.getItem('cosanostr-doh') || '').trim();
    if (
      !stored ||
      stored === LEGACY_DEFAULT_DOH_TEMPLATE ||
      stored === BARE_DEFAULT_DOH_TEMPLATE
    ) {
      return DEFAULT_DOH_TEMPLATE;
    }
    return stored;
  } catch {
    return DEFAULT_DOH_TEMPLATE;
  }
}

export function getNip05ApiBase(): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    const stored = localStorage.getItem('cosanostr-nip05-api');
    if (!stored || stored === 'http://127.0.0.1:3000') return '';
    return stored.replace(/\/$/, '');
  } catch {
    return '';
  }
}

// ---------- Low-level network resolution (Direct HNS/DNS/ENS IP first) ----------
export async function fetchTxtRecords(domainInput: string): Promise<string[]> {
  const domain = domainInput.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  if (!domain || domain.includes('@')) return [];

  const cached = getCachedTxtRecords(domain);
  if (cached) return cached;

  const noCache = bypassTxtCacheDomains.delete(domain);
  const settings = getResolverSettings();
  const dnsServers = getActiveDnsServers().map((d) => d.ip);
  const dohTemplate = getDohTemplate();

  // 1. Query configured HNS/DNS/ENS IP(s) directly (no DNSSEC required for TXT records)
  try {
    const resp = await nativeApiFetch('/api/dns/txt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        domain,
        dnsServers,
        fallbackDoh: settings.dohFallbackEnabled,
        doh: dohTemplate,
        dnssec: false,
        noCache,
      }),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { records?: string[] };
      if (Array.isArray(json.records) && json.records.length) {
        memoryTxtCache.set(domain, { records: json.records, ts: Date.now() });
        return json.records;
      }
    }
  } catch {
    // Fall through to optional DoH fallback below
  }

  // 2. Optional client-side DoH fallback ONLY if enabled in Settings
  if (settings.dohFallbackEnabled) {
    try {
      const url = buildDohTxtUrl(dohTemplate, domain);
      const resp = await fetch(url, {
        headers: { Accept: 'application/dns-json' },
        cache: 'no-store',
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          Answer?: Array<{ type: number; data: string }>;
        };
        if (Array.isArray(data.Answer)) {
          const records = data.Answer.filter((r) => r.type === 16).map((r) =>
            String(r.data || '').replace(/^"|"$/g, '').replace(/"\s*"/g, '')
          );
          if (records.length) {
            memoryTxtCache.set(domain, { records, ts: Date.now() });
            return records;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return [];
}

export async function resolveNip05Identifier(
  user: string,
  domain: string
): Promise<{ npub: string | null; hex: string | null; relays: string[] }> {
  if (!user || !domain || domain.includes('@')) {
    return { npub: null, hex: null, relays: [] };
  }
  const nip05 = `${user.toLowerCase()}@${domain.toLowerCase()}`;
  const apiBase = getNip05ApiBase();
  const settings = getResolverSettings();
  const allServers = getActiveDnsServers();
  const primaryIp = allServers[0]?.ip || '82.68.70.162';
  // Keep concise list: active DNS + at most 1 non-loopback fallback so dead local ports never delay lookups
  const fallbackIp = allServers.find(
    (s) => s.ip !== primaryIp && !s.ip.startsWith('127.') && s.ip !== '::1'
  )?.ip;
  const candidateServers = fallbackIp ? [primaryIp, fallbackIp] : [primaryIp];

  const queryViaServer = async (): Promise<{
    npub: string | null;
    hex: string | null;
    relays: string[];
  } | null> => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4200);
    try {
      const targetUrl = apiBase ? `${apiBase}/api/nip05/resolve` : '/api/nip05/resolve';
      const resp = await nativeApiFetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          nip05,
          dns: primaryIp,
          dnsServers: candidateServers,
          allowLocal: settings.allowLocalDns,
          dnssec: settings.dnssecEnabled,
        }),
        signal: ac.signal,
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        hex?: string;
        relays?: string[];
      };
      if (data?.hex && /^[0-9a-f]{64}$/i.test(data.hex)) {
        const hex = data.hex.toLowerCase();
        return {
          hex,
          npub: hexToNpub(hex),
          relays: Array.isArray(data.relays) ? data.relays : [],
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const queryDirectBrowser = async (): Promise<{
    npub: string | null;
    hex: string | null;
    relays: string[];
  } | null> => {
    const tryScheme = async (scheme: 'https' | 'http') => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 2500);
      try {
        const resp = await fetch(
          `${scheme}://${domain}/.well-known/nostr.json?name=${encodeURIComponent(user.toLowerCase())}`,
          { cache: 'no-store', signal: ac.signal }
        );
        if (!resp.ok) return null;
        const body = (await resp.json()) as {
          names?: Record<string, string>;
          relays?: Record<string, string[]>;
        };
        const names = body?.names || {};
        const targetLower = user.toLowerCase();
        let hit = names[targetLower] || names[nip05];
        if (!hit) {
          for (const [k, v] of Object.entries(names)) {
            if (k.toLowerCase() === targetLower || k.toLowerCase() === nip05) {
              hit = v;
              break;
            }
          }
        }
        if (typeof hit === 'string') {
          let hex: string | null = null;
          if (/^[0-9a-f]{64}$/i.test(hit.trim())) {
            hex = hit.trim().toLowerCase();
          } else if (hit.trim().toLowerCase().startsWith('npub1')) {
            hex = npubToHex(hit.trim().toLowerCase());
          }
          if (hex) {
            const relays = body?.relays?.[hit] || body?.relays?.[hex] || [];
            return { hex, npub: hexToNpub(hex), relays };
          }
        }
        return null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const httpsHit = await tryScheme('https');
    if (httpsHit) return httpsHit;
    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    if (!isHttpsPage) {
      return tryScheme('http');
    }
    return null;
  };

  if (settings.dnssecEnabled) {
    const hit = await queryViaServer();
    return hit || { npub: null, hex: null, relays: [] };
  }

  // Race server DNS+HTTPS and direct browser HTTPS in parallel; first valid hit returns immediately
  const attempts = [queryViaServer(), queryDirectBrowser()];
  const winner = await new Promise<{
    npub: string | null;
    hex: string | null;
    relays: string[];
  } | null>((resolve) => {
    let remaining = attempts.length;
    let settled = false;
    for (const p of attempts) {
      void p.then((res) => {
        if (settled) return;
        if (res && res.npub && res.hex) {
          settled = true;
          resolve(res);
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolve(null);
        }
      });
    }
  });

  return winner || { npub: null, hex: null, relays: [] };
}

// ---------- Unified Identity Resolution Entrypoint ----------
export async function resolveIdentity(rawQuery: string): Promise<ResolvedIdentity> {
  const query = String(rawQuery || '').trim();
  const classified = classifyIdentifier(query);
  const cacheKey = `${classified.kind}:${classified.normalized}`;
  const cached = memoryIdentityCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < RESOLVE_CACHE_TTL_MS) {
    return cached;
  }

  const emptyTxt: TxtProfileFields = { socials: [], wallets: [], rawRecords: [] };

  // 1. Direct npub / nprofile / hex
  if (
    classified.kind === 'npub' ||
    classified.kind === 'nprofile' ||
    classified.kind === 'hex'
  ) {
    let hex: string | null = null;
    let relays: string[] = [];
    if (classified.kind === 'hex') {
      hex = classified.normalized;
    } else {
      const dec = decodeNip19Entity(classified.normalized);
      hex = dec?.pubHex || npubToHex(classified.normalized);
      relays = dec?.relays || [];
    }
    const npub = hex ? hexToNpub(hex) : null;
    const saved = npub ? getVerifiedIdentity(npub) : {};
    const result: ResolvedIdentity = {
      query,
      kind: classified.kind,
      npub,
      hex,
      domain: saved.domain || null,
      nip05: saved.nip05 || null,
      ensName: saved.ens || null,
      verificationStatus: npub ? 'claimed_unverified' : 'not_found',
      verificationDetail: npub ? 'Direct Nostr public key' : 'Invalid public key',
      relays,
      txtFields: emptyTxt,
      cachedAt: Date.now(),
    };
    if (npub) memoryIdentityCache.set(cacheKey, result);
    return result;
  }

  // 2. NIP-05 (verify via .well-known/nostr.json HTTPS/HTTP and fetch TXT records from the domain in parallel)
  if (classified.kind === 'nip05' && classified.user && classified.domain) {
    const nip05 = classified.normalized;
    const domain = classified.domain;
    const [records, direct] = await Promise.all([
      fetchTxtRecords(domain).catch(() => [] as string[]),
      resolveNip05Identifier(classified.user, domain).catch(() => ({
        npub: null,
        hex: null,
        relays: [] as string[],
      })),
    ]);
    const txtFields = parseTxtProfileFields(records);
    const txtHex = records.map((r) => extractHexFromNostrTxt(r)).find(Boolean) || null;
    const txtNpub = txtHex ? hexToNpub(txtHex) : null;

    if (direct.npub && direct.hex) {
      saveVerifiedIdentity(direct.npub, { domain, nip05 });
      const res: ResolvedIdentity = {
        query,
        kind: 'nip05',
        npub: direct.npub,
        hex: direct.hex,
        domain,
        nip05,
        verificationStatus: 'verified_nip05',
        verificationDetail: `Verified via .well-known/nostr.json (${nip05})`,
        relays: direct.relays,
        txtFields,
        cachedAt: Date.now(),
      };
      memoryIdentityCache.set(cacheKey, res);
      return res;
    }

    if (txtHex && txtNpub) {
      saveVerifiedIdentity(txtNpub, { domain, nip05 });
      const res: ResolvedIdentity = {
        query,
        kind: 'nip05',
        npub: txtNpub,
        hex: txtHex,
        domain,
        nip05,
        verificationStatus: 'verified_dns_txt',
        verificationDetail: `Verified via HNS/DNS TXT record on ${domain}`,
        relays: [],
        txtFields,
        cachedAt: Date.now(),
      };
      memoryIdentityCache.set(cacheKey, res);
      return res;
    }

    return {
      query,
      kind: 'nip05',
      npub: null,
      hex: null,
      domain,
      nip05,
      verificationStatus: 'not_found',
      verificationDetail: `No DNS TXT or NIP-05 record found for ${nip05}`,
      relays: [],
      txtFields,
      cachedAt: Date.now(),
    };
  }

  // 3. ENS (.eth) resolution (ENS JSON-RPC + HNS/DNS/ENS IP TXT records)
  if (classified.kind === 'ens' && classified.domain) {
    const ensName = classified.domain;
    const dnsParam = getActiveDnsServers().map((d) => d.ip).join(',');
    try {
      const resp = await nativeApiFetch(
        `/api/ens/resolve?name=${encodeURIComponent(ensName)}&dns=${encodeURIComponent(dnsParam)}`
      );
      if (resp.ok) {
        const ensData = (await resp.json()) as {
          name: string;
          ethAddress: string | null;
          textRecords: Record<string, string>;
          nostrPubkey: string | null;
          dnsTxtRecords?: string[];
        };

        let hex: string | null = null;
        let npub: string | null = null;
        let detail = '';

        if (ensData.nostrPubkey) {
          if (/^[0-9a-f]{64}$/i.test(ensData.nostrPubkey)) {
            hex = ensData.nostrPubkey.toLowerCase();
            npub = hexToNpub(hex);
          } else if (ensData.nostrPubkey.toLowerCase().startsWith('npub1')) {
            hex = npubToHex(ensData.nostrPubkey.toLowerCase());
            npub = hex ? hexToNpub(hex) : null;
          }
          if (npub) detail = `Verified via ENS nostr text record (${ensName})`;
        }

        // Check ENS nip05 text record if nostr record wasn't set
        const nip05: string | null = ensData.textRecords?.nip05 || null;
        let relays: string[] = [];
        if (!npub && nip05 && nip05.includes('@')) {
          const at = nip05.lastIndexOf('@');
          const nRes = await resolveNip05Identifier(nip05.slice(0, at), nip05.slice(at + 1));
          if (nRes.npub && nRes.hex) {
            npub = nRes.npub;
            hex = nRes.hex;
            relays = nRes.relays;
            detail = `Verified via ENS nip05 text record (${nip05})`;
          }
        }

        // Also check DNS TXT records returned from configured HNS/DNS/ENS IP
        const dnsTxt = Array.isArray(ensData.dnsTxtRecords) ? ensData.dnsTxtRecords : [];
        if (!npub && dnsTxt.length) {
          for (const rec of dnsTxt) {
            const h = extractHexFromNostrTxt(rec);
            if (h) {
              const n = hexToNpub(h);
              if (n) {
                hex = h;
                npub = n;
                detail = `Verified via ENS/DNS TXT record (${ensName})`;
                break;
              }
            }
          }
        }

        const syntheticRecords: string[] = [...dnsTxt];
        if (ensData.textRecords?.url) syntheticRecords.push(`url:${ensData.textRecords.url}`);
        if (ensData.textRecords?.['com.twitter']) {
          syntheticRecords.push(`x:${ensData.textRecords['com.twitter']}`);
        }
        if (ensData.textRecords?.['com.github']) {
          syntheticRecords.push(`gh:${ensData.textRecords['com.github']}`);
        }
        if (ensData.textRecords?.email) syntheticRecords.push(`mail:${ensData.textRecords.email}`);
        if (ensData.ethAddress) syntheticRecords.push(`eth:${ensData.ethAddress}`);
        const txtFields = parseTxtProfileFields(syntheticRecords);

        if (npub && hex) {
          saveVerifiedIdentity(npub, { ens: ensName, domain: ensName, nip05 });
          const res: ResolvedIdentity = {
            query,
            kind: 'ens',
            npub,
            hex,
            domain: ensName,
            nip05,
            ensName,
            ethAddress: ensData.ethAddress,
            verificationStatus: 'verified_ens_txt',
            verificationDetail: detail,
            relays,
            txtFields,
            cachedAt: Date.now(),
          };
          memoryIdentityCache.set(cacheKey, res);
          return res;
        }

        return {
          query,
          kind: 'ens',
          npub: null,
          hex: null,
          domain: ensName,
          nip05,
          ensName,
          ethAddress: ensData.ethAddress,
          verificationStatus: 'not_found',
          verificationDetail: ensData.ethAddress
            ? `${ensName} resolves to ${ensData.ethAddress}, but has no verified nostr or nip05 ENS text record`
            : `No ENS nostr record found for ${ensName}`,
          relays: [],
          txtFields,
          cachedAt: Date.now(),
        };
      }
    } catch {
      // fall through
    }
  }

  // 4. HNS TLD / HNS SLD / ICANN Domain TXT + optional _@domain NIP-05
  const domain = classified.domain || classified.normalized;
  const records = await fetchTxtRecords(domain);
  const txtFields = parseTxtProfileFields(records);

  for (const r of records) {
    const hex = extractHexFromNostrTxt(r);
    if (hex) {
      const npub = hexToNpub(hex);
      if (npub) {
        saveVerifiedIdentity(npub, { domain });
        const res: ResolvedIdentity = {
          query,
          kind: classified.kind,
          npub,
          hex,
          domain,
          nip05: null,
          verificationStatus: 'verified_dns_txt',
          verificationDetail: `Verified via ${
            classified.kind === 'hns_tld'
              ? 'Handshake TLD'
              : classified.kind === 'hns_sld'
                ? 'Handshake SLD'
                : 'DNS'
          } TXT record (${domain})`,
          relays: [],
          txtFields,
          cachedAt: Date.now(),
        };
        memoryIdentityCache.set(cacheKey, res);
        return res;
      }
    }
  }

  // Check `_@domain` root NIP-05 if no TXT record contained npub
  const rootNip05 = await resolveNip05Identifier('_', domain);
  if (rootNip05.npub && rootNip05.hex) {
    saveVerifiedIdentity(rootNip05.npub, { domain, nip05: `_@${domain}` });
    const res: ResolvedIdentity = {
      query,
      kind: classified.kind,
      npub: rootNip05.npub,
      hex: rootNip05.hex,
      domain,
      nip05: `_@${domain}`,
      verificationStatus: 'verified_nip05',
      verificationDetail: `Verified via _@${domain} NIP-05`,
      relays: rootNip05.relays,
      txtFields,
      cachedAt: Date.now(),
    };
    memoryIdentityCache.set(cacheKey, res);
    return res;
  }

  return {
    query,
    kind: classified.kind,
    npub: null,
    hex: null,
    domain,
    nip05: null,
    verificationStatus: 'not_found',
    verificationDetail: `No Nostr TXT or NIP-05 record found for ${domain}`,
    relays: [],
    txtFields,
    cachedAt: Date.now(),
  };
}

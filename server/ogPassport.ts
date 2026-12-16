import fs from 'node:fs';
import { Resvg } from '@resvg/resvg-js';

// Official Nostr ostrich SVG path (matches src/components/icons/NostrLogo.tsx, viewBox="840 120 1350 1320")
const NOSTR_LOGO_PATH =
  'M1886.8 164.6c-38.4 9-55.1 67.2-34.7 120 9.5 25 25.6 44 65.4 78.2 24.5 20.8 45.8 42.3 53.6 53.6 14.9 21.9 14.5 56.7-1.2 94.6-17.6 42.4-73 59.5-135.9 41.8-7.2-2-33.9-11.1-59.5-20.4-94-33.6-109.2-37.4-150.6-37.4-86.3 0-162.5 21.7-258.5 73.6-52.8 28.3-85.5 36.2-176.4 42.4-99.6 6.8-140.3 16.7-172.9 42.2-32.5 25.5-54.1 84.6-41.1 112.6 6.7 14.8 30.9 33.8 70.6 55.4 28.8 15.5 38.3 15.3 65.7-2.5 32.6-21 54.2-27.6 90.1-27.6 24-0.2 28.2 1.1 46.5 13.5 22.7 15.6 61.9 31 118.5 46.7 30.5 8.5 37.9 12.9 35.8 21.4-2.8 10.9-95.9 92.9-118.8 104.5-20.1 10.4-32.5 25.1-37.9 45.8-4.8 17.8-8.5 23.9-45.7 77.1-18.9 27-44.6 64-57.1 82.1-34.5 49.8-36.3 51.3-62.7 56.1-34.4 6-41.6 13.8-37.2 40.2 4.1 25.5 4 27.1-4.2 44.6-17.8 38-16.9 79.3 1.7 79.6 8.2 0 11.8-3.4 19.7-19.4 7.6-15.7 17.6-29.4 35.8-49.2 14.9-16.3 34.8-43.1 150.3-201.3 41.7-57.4 43.9-59.7 62.4-69.3 20.6-10.6 32.5-24.1 36.1-41 1.5-6.9 13.1-17 65.4-57.5 28.9-22.5 38.6-27.9 77.7-43.9 12.2-5 17.8-6.8 17.2-5.3-0.5 1.1-8.4 14.2-17.5 29-51.8 83.2-63.6 114.6-52.4 140.2 5.6 12.9 17.6 20.1 31.7 19.2 7.8-0.4 12.3-2 29.5-10.6 20.3-10.1 36.1-15.7 105.2-37 120.6-37.3 111.6-35.7 116.3-20.8 6.8 20.7 15 26.8 39.1 28.9 13.9 1.2 23.5 4.5 27.7 9.7 3.4 4.1 15.7 9.5 21.8 9.5 9.2 0 13.5-4.4 13.5-13.6 0-8.5-1.5-11.3-36.9-64.4-26.1-39.2-33.2-44.6-57.1-44.6-12.5 0-8.7-1-135 37.6-44.8 13.7-82 24.7-82.7 24.5-2.8-1 44.2-66.2 67.4-93.7 26.8-31.6 35-36 89.5-47.1 77.7-15.9 133.3-33.2 151.4-47 28.6-22.2 45.8-65.5 48.8-122.7 1.3-27 3.6-32.4 17.2-40.5 97.6-58 146.7-123.5 149.9-200.2 1.2-30.4-3.2-52.6-15.3-76.4-11.1-22-21.7-33.6-56.8-62.2-42.5-34.7-50.8-44.5-50.8-59.4 0-24.2 13.9-30.1 74.1-30.8 34.4-0.5 42.9-1.9 46.5-8.5 4.1-7.7-8.9-18.6-27.5-23.3-18.5-4.7-28.9-10.1-46-24-26.4-21.8-46.5-28.4-69.7-23z';

const CANDIDATE_FONT_FILES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Medium.ttf',
  '/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
];

const AVAILABLE_FONT_FILES = CANDIDATE_FONT_FILES.filter((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

const SANS_FONT = fs.existsSync('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
  ? 'DejaVu Sans, sans-serif'
  : 'sans-serif';
const MONO_FONT = fs.existsSync('/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Medium.ttf')
  ? 'JetBrains Mono, DejaVu Sans Mono, monospace'
  : 'DejaVu Sans Mono, monospace';

const PNG_CACHE = new Map<string, { png: Buffer; ts: number }>();
const PNG_CACHE_TTL_MS = 5 * 60 * 1000;
const PNG_CACHE_MAX = 200;

function escapeXml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateLabel(input: string, maxLen: number): string {
  const clean = String(input || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(4, maxLen - 1))}…`;
}

function shortenNpubLabel(npub: string): string {
  const s = String(npub || '').trim();
  if (s.length <= 26) return s;
  return `${s.slice(0, 14)}…${s.slice(-10)}`;
}

function formatMrzSegment(raw: string): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '<')
    .replace(/^<+|<+$/g, '');
}

function svgToPngBuffer(svg: string): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
    font: {
      fontFiles: AVAILABLE_FONT_FILES,
      loadSystemFonts: AVAILABLE_FONT_FILES.length === 0,
      defaultFontFamily: 'DejaVu Sans',
    },
  });
  const rendered = resvg.render();
  return Buffer.from(rendered.asPng());
}

function readPngCache(key: string): Buffer | null {
  const hit = PNG_CACHE.get(key);
  if (hit && Date.now() - hit.ts < PNG_CACHE_TTL_MS) {
    return hit.png;
  }
  if (hit) PNG_CACHE.delete(key);
  return null;
}

function writePngCache(key: string, png: Buffer): void {
  if (PNG_CACHE.size >= PNG_CACHE_MAX) {
    const oldestKey = PNG_CACHE.keys().next().value;
    if (oldestKey) PNG_CACHE.delete(oldestKey);
  }
  PNG_CACHE.set(key, { png, ts: Date.now() });
}

export interface PassportOgOptions {
  identifier: string;
  mode?: 'tld' | 'sld' | 'ens' | 'nip05' | 'npub' | 'auto';
  npub?: string | null;
  displayName?: string | null;
  nip05?: string | null;
  canonicalUrl?: string | null;
  verified?: boolean;
}

function inferMode(
  identifier: string,
  requestedMode?: PassportOgOptions['mode']
): 'tld' | 'sld' | 'ens' | 'nip05' | 'npub' {
  if (requestedMode && requestedMode !== 'auto') return requestedMode;
  const clean = identifier.trim().toLowerCase();
  if (clean.startsWith('npub1') || clean.startsWith('nprofile1')) return 'npub';
  if (clean.includes('@')) return 'nip05';
  if (clean.endsWith('.eth')) return 'ens';
  if (!clean.includes('.')) return 'tld';
  return 'sld';
}

export function renderPassportOgPng(opts: PassportOgOptions): Buffer {
  const cleanId = truncateLabel(opts.identifier || 'cosanostr', 64);
  const mode = inferMode(cleanId, opts.mode);
  const cleanNpub = opts.npub ? shortenNpubLabel(opts.npub) : '';
  const cleanName = opts.displayName ? truncateLabel(opts.displayName, 36) : '';
  const cleanNip05 = opts.nip05 ? truncateLabel(opts.nip05, 42) : '';
  const defaultShareUrl =
    mode === 'tld'
      ? `https://${cleanId.replace(/\.cosanostr$/i, '')}.cosanostr`
      : `https://cosanostr/${cleanId}`;
  const shareUrl = truncateLabel(opts.canonicalUrl || defaultShareUrl, 54);

  const cacheKey = JSON.stringify([
    'passport-v1',
    cleanId,
    mode,
    cleanNpub,
    cleanName,
    cleanNip05,
    shareUrl,
    Boolean(opts.verified),
  ]);
  const cached = readPngCache(cacheKey);
  if (cached) return cached;

  const kindLabel =
    mode === 'tld'
      ? 'HANDSHAKE TLD PASSPORT'
      : mode === 'ens'
        ? 'ENS IDENTITY PASSPORT'
        : mode === 'nip05'
          ? 'NIP-05 IDENTITY PASSPORT'
          : mode === 'npub'
            ? 'NOSTR KEY PASSPORT'
            : 'DOMAIN TXT PASSPORT';

  const badgeLabel =
    mode === 'tld'
      ? 'HNS TLD'
      : mode === 'ens'
        ? 'ENS .ETH'
        : mode === 'nip05'
          ? 'NIP-05'
          : mode === 'npub'
            ? 'NPUB'
            : 'DNS / HNS';

  const statusText = opts.verified || cleanNpub
    ? 'TXT / NOSTR RECORD VERIFIED'
    : 'ON-CHAIN & TXT RESOLUTION';

  const idFontSize =
    cleanId.length <= 13
      ? 68
      : cleanId.length <= 20
        ? 54
        : cleanId.length <= 28
          ? 42
          : 34;

  const mrzSubject = formatMrzSegment(cleanId).slice(0, 34);
  const mrzLine1 = 'P<NOSTR<COSANOSTR<<IDENTITY<PASSPORT<<<<<<<<<<<<<<<<<<<<<<'.slice(0, 58);
  const mrzLine2 = `P<${badgeLabel.replace(/[^A-Z0-9]/g, '')}<<${mrzSubject}<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<`.slice(0, 58);

  const gridLines: string[] = [];
  for (let gx = 90; gx <= 1110; gx += 60) {
    gridLines.push(`<line x1="${gx}" y1="42" x2="${gx}" y2="588" stroke="#1d9bf0" stroke-opacity="0.04" stroke-width="1" />`);
  }
  for (let gy = 90; gy <= 540; gy += 60) {
    gridLines.push(`<line x1="48" y1="${gy}" x2="1152" y2="${gy}" stroke="#1d9bf0" stroke-opacity="0.04" stroke-width="1" />`);
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0a0c10" />
      <stop offset="60%" stop-color="#0d131d" />
      <stop offset="100%" stop-color="#09111b" />
    </linearGradient>
    <radialGradient id="glow" cx="0.82" cy="0.34" r="0.55">
      <stop offset="0%" stop-color="#1d9bf0" stop-opacity="0.24" />
      <stop offset="100%" stop-color="#1d9bf0" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1d9bf0" />
      <stop offset="100%" stop-color="#0284c7" />
    </linearGradient>
  </defs>

  <!-- Outer Canvas -->
  <rect width="1200" height="630" fill="url(#bgGrad)" />
  <rect width="1200" height="630" fill="url(#glow)" />

  <!-- Passport Booklet Card -->
  <rect x="48" y="42" width="1104" height="546" rx="28" fill="#11151d" stroke="#242b38" stroke-width="2" />
  <rect x="60" y="54" width="1080" height="522" rx="20" fill="none" stroke="#1e293b" stroke-width="1" />
  ${gridLines.join('\n  ')}

  <!-- Top Passport Header -->
  <rect x="86" y="80" width="54" height="54" rx="14" fill="url(#accentGrad)" />
  <svg x="95" y="89" width="36" height="36" viewBox="840 120 1350 1320">
    <path fill="#ffffff" d="${NOSTR_LOGO_PATH}" />
  </svg>

  <text x="156" y="103" font-family="${SANS_FONT}" font-size="22" font-weight="700" fill="#f1f5f9" letter-spacing="1.2">COSA NOSTR</text>
  <text x="156" y="126" font-family="${MONO_FONT}" font-size="13" fill="#8b95a5" letter-spacing="2">${escapeXml(kindLabel)}</text>

  <!-- Top-Right Verification Stamp Chip -->
  <rect x="836" y="84" width="278" height="44" rx="22" fill="#0f172a" stroke="#1d9bf0" stroke-opacity="0.55" stroke-width="1.5" />
  <svg x="854" y="95" width="22" height="22" viewBox="840 120 1350 1320">
    <path fill="#38bdf8" d="${NOSTR_LOGO_PATH}" />
  </svg>
  <text x="886" y="111" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#38bdf8">${escapeXml(badgeLabel)} · NOSTR</text>

  <!-- Divider under Header -->
  <line x1="86" y1="154" x2="1114" y2="154" stroke="#242b38" stroke-width="1.5" />

  <!-- Left Bio-Data Block -->
  <text x="86" y="198" font-family="${MONO_FONT}" font-size="13" fill="#8b95a5" letter-spacing="1.6">PASSPORT HOLDER / DOMAIN</text>

  <!-- Large Identifier (hnstld or domain.com) -->
  <text x="86" y="274" font-family="${SANS_FONT}" font-size="${idFontSize}" font-weight="700" fill="#ffffff">${escapeXml(cleanId)}</text>

  <!-- Share URL line -->
  <rect x="86" y="302" width="670" height="42" rx="10" fill="#0a0c10" stroke="#242b38" stroke-width="1" />
  <text x="104" y="328" font-family="${MONO_FONT}" font-size="18" fill="#38bdf8">${escapeXml(shareUrl)}</text>

  <!-- Nostr Key / Identity Row with Nostr Icon -->
  <rect x="86" y="364" width="670" height="86" rx="14" fill="#0d121b" stroke="#242b38" stroke-width="1" />
  <rect x="102" y="382" width="50" height="50" rx="12" fill="#1d9bf0" fill-opacity="0.16" stroke="#1d9bf0" stroke-opacity="0.4" stroke-width="1" />
  <svg x="111" y="391" width="32" height="32" viewBox="840 120 1350 1320">
    <path fill="#1d9bf0" d="${NOSTR_LOGO_PATH}" />
  </svg>

  <text x="170" y="401" font-family="${MONO_FONT}" font-size="13" fill="#10b981" font-weight="700">${escapeXml(statusText)}</text>
  <text x="170" y="427" font-family="${MONO_FONT}" font-size="17" fill="#e2e8f0">${escapeXml(
    cleanNpub || (cleanNip05 ? cleanNip05 : `nostr:${cleanId}`)
  )}</text>
  ${
    cleanName
      ? `<text x="530" y="401" font-family="${SANS_FONT}" font-size="14" font-weight="700" fill="#cbd5e1">${escapeXml(cleanName)}</text>`
      : ''
  }

  <!-- Right Passport Visa Seal with Nostr Icon -->
  <circle cx="966" cy="310" r="126" fill="#0a0c10" fill-opacity="0.72" stroke="#1d9bf0" stroke-opacity="0.55" stroke-width="2.5" />
  <circle cx="966" cy="310" r="110" fill="none" stroke="#38bdf8" stroke-opacity="0.4" stroke-width="1.5" stroke-dasharray="6 5" />
  <circle cx="966" cy="310" r="82" fill="#1d9bf0" fill-opacity="0.1" />
  <svg x="910" y="246" width="112" height="106" viewBox="840 120 1350 1320">
    <path fill="#f1f5f9" d="${NOSTR_LOGO_PATH}" />
  </svg>
  <text x="966" y="382" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#38bdf8" letter-spacing="1.8">NOSTR SEAL</text>
  <text x="966" y="403" text-anchor="middle" font-family="${MONO_FONT}" font-size="11" fill="#8b95a5" letter-spacing="1.4">${escapeXml(badgeLabel)}</text>

  <!-- Machine Readable Zone (MRZ) Passport Footer -->
  <line x1="86" y1="482" x2="1114" y2="482" stroke="#242b38" stroke-width="1.5" />
  <rect x="86" y="496" width="1028" height="62" rx="10" fill="#0a0c10" stroke="#1e293b" stroke-width="1" />
  <text x="108" y="522" font-family="${MONO_FONT}" font-size="16" fill="#8b95a5" letter-spacing="1.6">${escapeXml(mrzLine1)}</text>
  <text x="108" y="546" font-family="${MONO_FONT}" font-size="16" fill="#cbd5e1" letter-spacing="1.6">${escapeXml(mrzLine2)}</text>
</svg>`;

  const png = svgToPngBuffer(svg);
  writePngCache(cacheKey, png);
  return png;
}

export function renderDefaultOgPng(opts?: {
  title?: string;
  description?: string;
  canonicalOrigin?: string;
}): Buffer {
  const title = truncateLabel(opts?.title || 'COSA NOSTR', 44);
  const subtitle = truncateLabel(
    opts?.description || 'Decentralized Nostr Client · HNS · DNS · ENS',
    76
  );
  const origin = truncateLabel(opts?.canonicalOrigin || 'https://cosanostr', 48);

  const cacheKey = JSON.stringify(['default-v1', title, subtitle, origin]);
  const cached = readPngCache(cacheKey);
  if (cached) return cached;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0a0c10" />
      <stop offset="100%" stop-color="#0e1624" />
    </linearGradient>
    <radialGradient id="halo" cx="0.78" cy="0.35" r="0.58">
      <stop offset="0%" stop-color="#1d9bf0" stop-opacity="0.28" />
      <stop offset="100%" stop-color="#1d9bf0" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect width="1200" height="630" fill="url(#bg)" />
  <rect width="1200" height="630" fill="url(#halo)" />
  <rect x="44" y="40" width="1112" height="550" rx="28" fill="#11151d" stroke="#242b38" stroke-width="2" />

  <!-- Brand Emblem with Nostr Icon -->
  <rect x="86" y="88" width="84" height="84" rx="22" fill="#1d9bf0" />
  <svg x="102" y="104" width="52" height="52" viewBox="840 120 1350 1320">
    <path fill="#ffffff" d="${NOSTR_LOGO_PATH}" />
  </svg>

  <text x="192" y="128" font-family="${SANS_FONT}" font-size="44" font-weight="700" fill="#ffffff" letter-spacing="-0.5">${escapeXml(title)}</text>
  <text x="192" y="162" font-family="${MONO_FONT}" font-size="18" fill="#38bdf8">${escapeXml(origin)}</text>

  <text x="86" y="246" font-family="${SANS_FONT}" font-size="28" font-weight="700" fill="#e2e8f0">Identity-First Nostr Client for Handshake, DNS &amp; ENS</text>
  <text x="86" y="286" font-family="${SANS_FONT}" font-size="20" fill="#8b95a5">${escapeXml(subtitle)}</text>

  <!-- Feature Passport Chips -->
  <rect x="86" y="340" width="244" height="72" rx="14" fill="#0a0c10" stroke="#242b38" stroke-width="1.5" />
  <text x="106" y="370" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#38bdf8">HNS / DNS / ENS</text>
  <text x="106" y="394" font-family="${SANS_FONT}" font-size="14" fill="#cbd5e1">TXT &amp; NIP-05 Profiles</text>

  <rect x="348" y="340" width="244" height="72" rx="14" fill="#0a0c10" stroke="#242b38" stroke-width="1.5" />
  <text x="368" y="370" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#10b981">PRIVATE GRAPH</text>
  <text x="368" y="394" font-family="${SANS_FONT}" font-size="14" fill="#cbd5e1">Local + Kind-3 Follows</text>

  <rect x="610" y="340" width="244" height="72" rx="14" fill="#0a0c10" stroke="#242b38" stroke-width="1.5" />
  <text x="630" y="370" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#f59e0b">NIP-17 &amp; ZAPS</text>
  <text x="630" y="394" font-family="${SANS_FONT}" font-size="14" fill="#cbd5e1">Gift-Wrap DMs &amp; LNURL</text>

  <!-- Right Side Mini Passport Preview -->
  <rect x="884" y="88" width="230" height="324" rx="20" fill="#0a0c10" stroke="#1d9bf0" stroke-opacity="0.5" stroke-width="1.5" />
  <circle cx="999" cy="186" r="56" fill="#1d9bf0" fill-opacity="0.14" stroke="#1d9bf0" stroke-opacity="0.45" stroke-width="1.5" />
  <svg x="963" y="150" width="72" height="72" viewBox="840 120 1350 1320">
    <path fill="#f1f5f9" d="${NOSTR_LOGO_PATH}" />
  </svg>
  <text x="999" y="280" text-anchor="middle" font-family="${MONO_FONT}" font-size="14" font-weight="700" fill="#38bdf8">hnstld.cosanostr</text>
  <text x="999" y="308" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" fill="#94a3b8">cosanostr/domain.com</text>
  <text x="999" y="378" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" fill="#10b981">DNSSEC · DANE · NIP-55</text>

  <!-- Footer Strip -->
  <line x1="86" y1="468" x2="1114" y2="468" stroke="#242b38" stroke-width="1.5" />
  <svg x="86" y="494" width="32" height="32" viewBox="840 120 1350 1320">
    <path fill="#38bdf8" d="${NOSTR_LOGO_PATH}" />
  </svg>
  <text x="132" y="516" font-family="${MONO_FONT}" font-size="16" fill="#cbd5e1">Resolve any Handshake TLD, ICANN DNS, ENS (.eth), or NIP-05 directly in your browser.</text>
</svg>`;

  const png = svgToPngBuffer(svg);
  writePngCache(cacheKey, png);
  return png;
}

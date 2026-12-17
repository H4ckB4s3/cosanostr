import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  DEFAULT_DNS_SERVERS,
  isPermittedTargetIP,
  resolveTargetAddresses,
} from './dnsNip05.ts';
import {
  quickLookupProfileForOg,
  resolveEntryDescriptor,
} from './seoOg.ts';

export interface LinkPreviewResult {
  url: string;
  hostname: string;
  title: string;
  description: string;
  image: string | null;
  siteName: string;
  identifier?: string;
  isCosanostrProfile?: boolean;
}

const MAX_HTML_BYTES = 196_608;
const LINK_FETCH_TIMEOUT_MS = 3500;
const LINK_CACHE_TTL_MS = 10 * 60 * 1000;

const LINK_PREVIEW_CACHE = new Map<
  string,
  { result: LinkPreviewResult; ts: number }
>();

function decodeHtmlEntities(input: string): string {
  return String(input || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag)) !== null) {
    const k = m[1].toLowerCase();
    const v = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[k] = decodeHtmlEntities(v).trim();
  }
  return attrs;
}

function resolveSafeHttpUrl(raw: string, baseUrl: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /^(javascript|data|vbscript|file):/i.test(trimmed)) {
    return null;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

export function extractOgMetaFromHtml(
  html: string,
  baseUrl: string
): {
  title: string;
  description: string;
  image: string | null;
  siteName: string;
} {
  const metaMap = new Map<string, string>();
  const metaTagRe = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRe.exec(html)) !== null) {
    const attrs = parseTagAttributes(match[0]);
    const key = (attrs.property || attrs.name || '').toLowerCase();
    const content = attrs.content || '';
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  let docTitle = '';
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    docTitle = decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim());
  }

  const rawTitle =
    metaMap.get('og:title') ||
    metaMap.get('twitter:title') ||
    docTitle ||
    '';
  const rawDesc =
    metaMap.get('og:description') ||
    metaMap.get('twitter:description') ||
    metaMap.get('description') ||
    '';
  const rawImage =
    metaMap.get('og:image') ||
    metaMap.get('og:image:secure_url') ||
    metaMap.get('twitter:image') ||
    metaMap.get('twitter:image:src') ||
    '';
  const rawSiteName = metaMap.get('og:site_name') || '';

  return {
    title: rawTitle.slice(0, 180),
    description: rawDesc.slice(0, 320),
    image: rawImage ? resolveSafeHttpUrl(rawImage, baseUrl) : null,
    siteName: rawSiteName.slice(0, 80),
  };
}

function fetchHtmlWithAddresses(opts: {
  url: string;
  addresses: string[];
  dnsServers: string[];
  redirectsLeft?: number;
}): Promise<{ finalUrl: string; html: string }> {
  const { url, addresses, dnsServers, redirectsLeft = 3 } = opts;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return Promise.reject(new Error('Only http:// and https:// URLs are allowed'));
  }
  const domain = parsed.hostname.toLowerCase();
  const explicitPort = parsed.port ? Number(parsed.port) : null;
  const pathAndQuery = `${parsed.pathname || '/'}${parsed.search || ''}`;

  // Prefer IPv4 addresses first so broken IPv6 routes don't stall previews
  const sortedAddrs = [...addresses].sort((a, b) => {
    const af = net.isIP(a);
    const bf = net.isIP(b);
    if (af === bf) return 0;
    return af === 4 ? -1 : 1;
  });

  return new Promise((resolve, reject) => {
    let idx = 0;
    let settled = false;
    let lastError: Error | null = null;

    const finishErr = (err?: Error) => {
      if (settled) return;
      settled = true;
      reject(err || lastError || new Error('Failed to fetch link preview'));
    };

    const tryNext = () => {
      if (settled) return;
      if (idx >= sortedAddrs.length) {
        finishErr();
        return;
      }
      const ip = sortedAddrs[idx++];
      if (!isPermittedTargetIP(ip, false)) {
        lastError = new Error('Blocked non-public target IP');
        tryNext();
        return;
      }

      const useHttps = parsed.protocol === 'https:';
      const mod = useHttps ? https : http;
      const port = explicitPort || (useHttps ? 443 : 80);
      const hostHeader = explicitPort ? `${domain}:${explicitPort}` : domain;
      let attemptDone = false;

      const onAttemptFail = (err?: Error) => {
        if (err) lastError = err;
        if (attemptDone || settled) return;
        attemptDone = true;
        tryNext();
      };

      const reqOpts: https.RequestOptions = {
        host: ip,
        port,
        path: pathAndQuery,
        agent: false,
        headers: {
          Host: hostHeader,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Encoding': 'identity',
          'User-Agent': 'CosaNostrBot/1.0 (+https://cosanostr)',
        },
      };
      if (useHttps) {
        reqOpts.servername = domain;
        reqOpts.rejectUnauthorized = true;
      }

      const req = mod.get(reqOpts, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          const nextLoc = res.headers.location;
          res.resume();
          attemptDone = true;
          let nextUrl: URL;
          try {
            nextUrl = new URL(nextLoc, url);
          } catch {
            onAttemptFail(new Error('Invalid redirect location'));
            return;
          }
          if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
            onAttemptFail(new Error('Blocked non-HTTP redirect'));
            return;
          }
          resolveTargetAddresses(nextUrl.hostname.toLowerCase(), dnsServers, {
            port: nextUrl.port ? Number(nextUrl.port) : nextUrl.protocol === 'https:' ? 443 : 80,
            dnssec: false,
            allowLocal: false,
          })
            .then((resolvedNext) =>
              fetchHtmlWithAddresses({
                url: nextUrl.toString(),
                addresses: resolvedNext.addresses.slice(0, 3),
                dnsServers,
                redirectsLeft: redirectsLeft - 1,
              })
            )
            .then((out) => {
              if (!settled) {
                settled = true;
                resolve(out);
              }
            })
            .catch((e) => finishErr(e instanceof Error ? e : new Error(String(e))));
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          onAttemptFail(new Error(`HTTP ${status}`));
          return;
        }

        const ctype = String(res.headers['content-type'] || '').toLowerCase();
        if (ctype && !ctype.includes('text/html') && !ctype.includes('application/xhtml+xml')) {
          res.resume();
          onAttemptFail(new Error('URL did not return HTML content'));
          return;
        }

        let html = '';
        let byteLen = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          byteLen += Buffer.byteLength(chunk);
          if (byteLen > MAX_HTML_BYTES) {
            html += chunk.slice(0, Math.max(0, MAX_HTML_BYTES - (byteLen - chunk.length)));
            req.destroy();
            if (!settled) {
              settled = true;
              resolve({ finalUrl: url, html });
            }
            return;
          }
          html += chunk;
          if (html.includes('</head>')) {
            req.destroy();
            if (!settled) {
              settled = true;
              resolve({ finalUrl: url, html });
            }
          }
        });
        res.on('end', () => {
          if (attemptDone || settled) return;
          settled = true;
          resolve({ finalUrl: url, html });
        });
        res.on('error', (err) => onAttemptFail(err));
      });

      req.setTimeout(LINK_FETCH_TIMEOUT_MS, () => {
        req.destroy(new Error('Link preview timeout'));
      });
      req.on('error', (err) => onAttemptFail(err));
    };

    tryNext();
  });
}

export async function fetchLinkPreviewServer(rawUrl: string): Promise<LinkPreviewResult> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 1024) {
    throw new Error('Invalid preview URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported');
  }

  const normalizedUrl = parsed.toString();
  const cached = LINK_PREVIEW_CACHE.get(normalizedUrl);
  if (cached && Date.now() - cached.ts < LINK_CACHE_TTL_MS) {
    return cached.result;
  }

  const host = parsed.hostname.toLowerCase();

  // In-process resolution for Cosa Nostr apex & wildcard Handshake URLs
  // (avoids external DNS / DANE / loopback issues for https://hnstld.cosanostr)
  if (host === 'cosanostr' || host.endsWith('.cosanostr')) {
    const descriptor = resolveEntryDescriptor({
      hostname: host,
      pathname: parsed.pathname,
      queryDomain: parsed.searchParams.get('domain') || undefined,
      queryId: parsed.searchParams.get('id') || undefined,
    });

    if (descriptor.identifier) {
      const id = descriptor.identifier;
      const isTld = descriptor.routeMode === 'tld';
      const passportType = isTld
        ? 'tld'
        : id.toLowerCase().endsWith('.eth')
          ? 'ens'
          : id.includes('@')
            ? 'nip05'
            : id.toLowerCase().startsWith('npub1')
              ? 'npub'
              : 'sld';

      const lookup = await quickLookupProfileForOg(id, 900).catch(() => ({
        npub: null,
        records: [] as string[],
      }));

      const ogParams = new URLSearchParams({ id, type: passportType });
      if (lookup.npub) ogParams.set('npub', lookup.npub);

      const title = id;
      const description = lookup.npub || '';

      const result: LinkPreviewResult = {
        url: normalizedUrl,
        hostname: host,
        title,
        description,
        image: `/api/og/passport.png?${ogParams.toString()}`,
        siteName: host,
        identifier: id,
        isCosanostrProfile: true,
      };
      if (LINK_PREVIEW_CACHE.size > 400) LINK_PREVIEW_CACHE.clear();
      LINK_PREVIEW_CACHE.set(normalizedUrl, { result, ts: Date.now() });
      return result;
    }

    const rootResult: LinkPreviewResult = {
      url: normalizedUrl,
      hostname: host,
      title: 'Cosa Nostr',
      description: 'Identity-First Nostr Client',
      image: '/api/og/default.png',
      siteName: 'Cosa Nostr',
    };
    if (LINK_PREVIEW_CACHE.size > 400) LINK_PREVIEW_CACHE.clear();
    LINK_PREVIEW_CACHE.set(normalizedUrl, { result: rootResult, ts: Date.now() });
    return rootResult;
  }

  const dnsServers = DEFAULT_DNS_SERVERS.map((d) => d.ip).filter(
    (ip) => !ip.startsWith('127.') && ip !== '::1'
  );
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const resolved = await resolveTargetAddresses(host, dnsServers, {
    port,
    dnssec: false,
    allowLocal: false,
  });

  const { finalUrl, html } = await fetchHtmlWithAddresses({
    url: normalizedUrl,
    addresses: resolved.addresses.slice(0, 3),
    dnsServers,
    redirectsLeft: 3,
  });

  const meta = extractOgMetaFromHtml(html, finalUrl);
  const finalHost = (() => {
    try {
      return new URL(finalUrl).hostname.toLowerCase();
    } catch {
      return host;
    }
  })();

  const result: LinkPreviewResult = {
    url: finalUrl,
    hostname: finalHost,
    title: meta.title || finalHost,
    description: meta.description,
    image: meta.image,
    siteName: meta.siteName || finalHost,
  };

  if (LINK_PREVIEW_CACHE.size > 400) LINK_PREVIEW_CACHE.clear();
  LINK_PREVIEW_CACHE.set(normalizedUrl, { result, ts: Date.now() });
  return result;
}

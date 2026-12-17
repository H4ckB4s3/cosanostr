import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { ensNamehash, keccak256Hex } from '../src/lib/identity/keccak.ts';
import { npubToHex } from '../src/lib/nostr/crypto.ts';
import {
  DNS_TYPE,
  type DnssecStatus,
  parseDnsEndpoint,
  queryRecordsWithDnssec,
  type TlsaData,
  verifyCertificateWithTlsa,
} from './dnsLite.ts';

const MAX_RESPONSE_SIZE = 65536;
const REQUEST_TIMEOUT = 3000;

const ALLOW_LOCAL = (process.env.ALLOW_LOCAL || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export const DEFAULT_DNS_SERVERS = [
  { ip: '82.68.70.162', label: 'James Stevens Primary (HNS/DNS/ENS)' },
  { ip: '82.68.70.163', label: 'James Stevens Secondary (HNS/DNS/ENS)' },
  { ip: '51.24.7.1', label: 'EasyHNS (HNS/DNS)' },
  { ip: '127.0.0.1:5350', label: 'Local Handshake / letsdane (127.0.0.1:5350)' },
  { ip: '127.0.0.1', label: 'Local Resolver (127.0.0.1:53)' },
  { ip: '9.9.9.9', label: 'Quad9 (DNS)' },
  { ip: '1.1.1.1', label: 'Cloudflare (DNS)' },
];

const SERVER_TXT_CACHE = new Map<
  string,
  {
    result: {
      domain: string;
      records: string[];
      source: string;
      dnsServer?: string;
      dnssecStatus?: DnssecStatus;
    };
    ts: number;
  }
>();
const SERVER_TXT_CACHE_TTL_MS = 45_000;

const ENS_REGISTRY_ADDRESS = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';
const ENS_RPC_ENDPOINTS = [
  'https://ethereum-rpc.publicnode.com',
  'https://cloudflare-eth.com',
  'https://rpc.ankr.com/eth',
];

function ipv4ToNumber(ip: string): number | null {
  if (net.isIP(ip) !== 4) return null;
  const p = ip.split('.').map(Number);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function inIPv4Range(ip: string, network: string, bits: number): boolean {
  const a = ipv4ToNumber(ip);
  const b = ipv4ToNumber(network);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) >>> 0 === (b & mask) >>> 0;
}

export function isPublicIPv4(ip: string): boolean {
  if (net.isIP(ip) !== 4) return false;
  const blocked: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  return !blocked.some(([n, b]) => inIPv4Range(ip, n, b));
}

function expandIPv6(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  let n = ip.toLowerCase();
  if (n.includes('.')) {
    const c = n.lastIndexOf(':');
    const v4 = n.slice(c + 1);
    const num = ipv4ToNumber(v4);
    if (num === null) return null;
    const hi = Math.floor(num / 65536);
    const lo = num % 65536;
    n = n.slice(0, c + 1) + hi.toString(16) + ':' + lo.toString(16);
  }
  const halves = n.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string): number[] =>
    h
      ? h.split(':').map((p) => {
          if (!/^[0-9a-f]{1,4}$/.test(p)) throw new Error('bad');
          return parseInt(p, 16);
        })
      : [];
  try {
    const L = parse(halves[0]);
    const R = parse(halves[1] || '');
    const missing = 8 - L.length - R.length;
    if (
      (halves.length === 1 && missing !== 0) ||
      (halves.length === 2 && missing < 1)
    ) {
      return null;
    }
    return [...L, ...Array<number>(missing).fill(0), ...R];
  } catch {
    return null;
  }
}

export function isPublicIPv6(ip: string): boolean {
  const g = expandIPv6(ip);
  if (!g) return false;
  if ((g[0] & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2001 && g[1] <= 0x01ff) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  if (g[0] === 0x2002) return false;
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return false;
  return true;
}

function ipv6ToBigInt(ip: string): bigint | null {
  const g = expandIPv6(ip);
  if (!g) return null;
  let n = 0n;
  for (const x of g) n = (n << 16n) | BigInt(x);
  return n;
}

function ipv6InCidr(ip: string, base: string, bits: number): boolean {
  const a = ipv6ToBigInt(ip);
  const b = ipv6ToBigInt(base);
  if (a === null || b === null) return false;
  const mask =
    bits === 0
      ? 0n
      : ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - bits)) - 1n);
  return (a & mask) === (b & mask);
}

function isAllowedLocalByEnv(ip: string): boolean {
  if (!ALLOW_LOCAL.length) return false;
  for (const cidr of ALLOW_LOCAL) {
    const [base, bitsStr] = cidr.split('/');
    const bits = parseInt(bitsStr, 10);
    if (net.isIP(base) === 4 && net.isIP(ip) === 4 && inIPv4Range(ip, base, bits)) {
      return true;
    }
    if (net.isIP(base) === 6 && net.isIP(ip) === 6 && ipv6InCidr(ip, base, bits)) {
      return true;
    }
    if (!bitsStr && base === ip) return true;
  }
  return false;
}

// Strict public IP check (preserved for tests & safe defaults)
export function isPublicIP(ip: string, allowLocal = false): boolean {
  const f = net.isIP(ip);
  if (f === 4) return isPublicIPv4(ip) || (allowLocal && isAllowedLocalByEnv(ip));
  if (f === 6) return isPublicIPv6(ip) || (allowLocal && isAllowedLocalByEnv(ip));
  return false;
}

// Target HTTP/WS IP policy: always blocks cloud metadata (169.254.0.0/16, fe80::/10),
// while permitting user-enabled loopback/LAN when allowLocal=true.
export function isPermittedTargetIP(ip: string, allowLocal = false): boolean {
  const fam = net.isIP(ip);
  if (fam === 0) return false;
  if (fam === 4) {
    if (inIPv4Range(ip, '169.254.0.0', 16)) return false;
    if (isPublicIPv4(ip)) return true;
    if (!allowLocal) return isAllowedLocalByEnv(ip);
    return (
      inIPv4Range(ip, '127.0.0.0', 8) ||
      inIPv4Range(ip, '10.0.0.0', 8) ||
      inIPv4Range(ip, '172.16.0.0', 12) ||
      inIPv4Range(ip, '192.168.0.0', 16) ||
      isAllowedLocalByEnv(ip)
    );
  }
  if (fam === 6) {
    if (ipv6InCidr(ip, 'fe80::', 10)) return false;
    if (isPublicIPv6(ip)) return true;
    if (!allowLocal) return isAllowedLocalByEnv(ip);
    return (
      ipv6InCidr(ip, '::1', 128) ||
      ipv6InCidr(ip, 'fc00::', 7) ||
      isAllowedLocalByEnv(ip)
    );
  }
  return false;
}

// DNS resolver endpoint validation: blocks link-local metadata 169.254.0.0/16,
// allows user-configured public or local/LAN DNS server IPs (e.g. 127.0.0.1:5350).
export function isValidDnsEndpoint(endpoint: string): boolean {
  const parsed = parseDnsEndpoint(endpoint);
  if (!parsed) return false;
  if (net.isIP(parsed.ip) === 4 && inIPv4Range(parsed.ip, '169.254.0.0', 16)) {
    return false;
  }
  if (net.isIP(parsed.ip) === 6 && ipv6InCidr(parsed.ip, 'fe80::', 10)) {
    return false;
  }
  return true;
}

function combineDnssecStatus(a: DnssecStatus, b: DnssecStatus): DnssecStatus {
  if (a === 'failed' || b === 'failed') return 'failed';
  if (a === 'verified' || b === 'verified') return 'verified';
  if (a === 'ad_authenticated' || b === 'ad_authenticated') return 'ad_authenticated';
  return 'unsigned';
}

export async function resolveHostViaDnsServer(opts: {
  domain: string;
  dnsServer: string;
  port?: number;
  dnssec?: boolean;
  allowLocal?: boolean;
}): Promise<{
  addresses: string[];
  dnssecStatus: DnssecStatus;
  tlsaRecords: TlsaData[];
}> {
  const { domain, dnsServer, port = 443, dnssec = false, allowLocal = false } = opts;
  if (!isValidDnsEndpoint(dnsServer)) {
    throw new Error(`Invalid DNS server endpoint: ${dnsServer}`);
  }

  // Query A and AAAA directly from the configured HNS/DNS/ENS IP
  const [aRes, aaaaRes, tlsaRes] = await Promise.allSettled([
    queryRecordsWithDnssec(dnsServer, domain, DNS_TYPE.A, dnssec),
    queryRecordsWithDnssec(dnsServer, domain, DNS_TYPE.AAAA, dnssec),
    dnssec
      ? queryRecordsWithDnssec(dnsServer, `_${port}._tcp.${domain}`, DNS_TYPE.TLSA, true)
      : Promise.resolve(null),
  ]);

  const v4 =
    aRes.status === 'fulfilled'
      ? aRes.value.records
          .map((r) => (typeof r.value === 'string' ? r.value : ''))
          .filter((ip) => net.isIP(ip) === 4)
      : [];
  const v6 =
    aaaaRes.status === 'fulfilled'
      ? aaaaRes.value.records
          .map((r) => (typeof r.value === 'string' ? r.value : ''))
          .filter((ip) => net.isIP(ip) === 6)
      : [];

  let dnssecStatus: DnssecStatus = 'unsigned';
  if (aRes.status === 'fulfilled') {
    dnssecStatus = combineDnssecStatus(dnssecStatus, aRes.value.dnssecStatus);
  }
  if (aaaaRes.status === 'fulfilled') {
    dnssecStatus = combineDnssecStatus(dnssecStatus, aaaaRes.value.dnssecStatus);
  }

  let tlsaRecords: TlsaData[] = [];
  if (tlsaRes.status === 'fulfilled' && tlsaRes.value) {
    if (tlsaRes.value.dnssecStatus === 'failed') {
      dnssecStatus = 'failed';
    } else if (
      tlsaRes.value.dnssecStatus === 'verified' ||
      tlsaRes.value.dnssecStatus === 'ad_authenticated'
    ) {
      tlsaRecords = tlsaRes.value.records
        .map((r) => r.value)
        .filter((v): v is TlsaData => Boolean(v && typeof v === 'object' && 'certData' in v));
      if (tlsaRecords.length) {
        dnssecStatus = combineDnssecStatus(dnssecStatus, tlsaRes.value.dnssecStatus);
      }
    }
  }

  if (dnssec && dnssecStatus === 'failed') {
    throw new Error(`DNSSEC verification failed for ${domain} via ${dnsServer}`);
  }

  const all = [...new Set([...v4, ...v6])];
  if (!all.length) {
    throw new Error(`No A/AAAA records returned for ${domain} via ${dnsServer}`);
  }
  const permitted = all.filter((ip) => isPermittedTargetIP(ip, allowLocal));
  if (!permitted.length) {
    throw new Error('Resolved non-public IP address rejected');
  }
  return { addresses: permitted, dnssecStatus, tlsaRecords };
}

export async function resolveTargetAddresses(
  domain: string,
  candidateServers: string[],
  options: { port?: number; dnssec?: boolean; allowLocal?: boolean } = {}
): Promise<{
  addresses: string[];
  usedDnsServer: string;
  dnssecStatus: DnssecStatus;
  tlsaRecords: TlsaData[];
}> {
  const { port = 443, dnssec = false, allowLocal = false } = options;

  if (net.isIP(domain) !== 0) {
    if (!isPermittedTargetIP(domain, allowLocal)) {
      throw new Error('Resolved non-public IP address rejected');
    }
    return {
      addresses: [domain],
      usedDnsServer: 'literal',
      dnssecStatus: 'unsigned',
      tlsaRecords: [],
    };
  }

  let addresses: string[] = [];
  let usedDnsServer = candidateServers[0] || 'system';
  let dnssecStatus: DnssecStatus = 'unsigned';
  let tlsaRecords: TlsaData[] = [];
  let lastErr: Error | null = null;

  const validServers = candidateServers.filter((srv) => isValidDnsEndpoint(srv));
  for (let i = 0; i < validServers.length; i += 3) {
    const wave = validServers.slice(i, i + 3);
    try {
      const winner = await Promise.any(
        wave.map(async (srv) => {
          const resolved = await resolveHostViaDnsServer({
            domain,
            dnsServer: srv,
            port,
            dnssec,
            allowLocal,
          });
          return { srv, resolved };
        })
      );
      addresses = winner.resolved.addresses;
      usedDnsServer = winner.srv;
      dnssecStatus = winner.resolved.dnssecStatus;
      tlsaRecords = winner.resolved.tlsaRecords;
      lastErr = null;
      break;
    } catch (aggErr) {
      const errs =
        aggErr instanceof AggregateError
          ? aggErr.errors
          : [aggErr];
      for (const err of errs) {
        const msg = err instanceof Error ? err.message : String(err);
        lastErr = err instanceof Error ? err : new Error(msg);
        if (dnssec && msg.includes('DNSSEC verification failed')) {
          throw lastErr;
        }
      }
    }
  }

  if (!addresses.length && !dnssec) {
    try {
      const sysAddrs = await dns.promises.lookup(domain, { all: true });
      const permitted = [...new Set(sysAddrs.map((a) => a.address))].filter((ip) =>
        isPermittedTargetIP(ip, allowLocal)
      );
      if (permitted.length) {
        addresses = permitted;
        usedDnsServer = 'system';
        lastErr = null;
      }
    } catch {
      // ignore system DNS fallback errors
    }
  }

  if (!addresses.length) {
    throw lastErr || new Error(`Could not resolve ${domain}`);
  }

  return { addresses, usedDnsServer, dnssecStatus, tlsaRecords };
}

function fetchJsonFromResolvedUrl(opts: {
  url: string;
  addresses: string[];
  candidateServers: string[];
  allowLocal: boolean;
  tlsaRecords?: TlsaData[];
  dnssecVerified?: boolean;
  maxBytes?: number;
  tryHttpFallbackOnHttpsFail?: boolean;
  redirectsLeft?: number;
  accept?: string;
}): Promise<unknown> {
  const {
    url,
    addresses,
    candidateServers,
    allowLocal,
    tlsaRecords = [],
    dnssecVerified = false,
    maxBytes = MAX_RESPONSE_SIZE,
    tryHttpFallbackOnHttpsFail = false,
    redirectsLeft = 3,
    accept = 'application/json',
  } = opts;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.reject(new Error('Invalid URL'));
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return Promise.reject(new Error('Only http:// and https:// URLs are allowed'));
  }

  const domain = parsed.hostname.toLowerCase();
  const explicitPort = parsed.port ? Number(parsed.port) : null;
  const pathAndQuery = `${parsed.pathname || '/'}${parsed.search || ''}`;

  return new Promise((resolve, reject) => {
    let index = 0;
    let completed = false;
    let lastError: Error | null = null;
    const fail = (e?: Error) => {
      if (completed) return;
      completed = true;
      reject(e || lastError || new Error('All connections failed'));
    };
    const succeed = (d: unknown) => {
      if (completed) return;
      completed = true;
      resolve(d);
    };

    function tryProtocol(ip: string, useHttps: boolean, onFail: () => void) {
      if (!isPermittedTargetIP(ip, allowLocal)) {
        lastError = new Error('Resolved non-public IP address rejected');
        return onFail();
      }
      const mod = useHttps ? https : http;
      const port = explicitPort || (useHttps ? 443 : 80);
      let done = false;
      const attemptFail = (err?: Error) => {
        if (err) lastError = err;
        if (done || completed) return;
        done = true;
        onFail();
      };

      const canUseDane = useHttps && dnssecVerified && tlsaRecords.length > 0;
      const hostHeader = explicitPort ? `${domain}:${explicitPort}` : domain;
      const reqOpts: https.RequestOptions = {
        host: ip,
        port,
        path: pathAndQuery,
        agent: false,
        headers: {
          Accept: accept,
          Host: hostHeader,
          'User-Agent': 'CosaNostr/1.0',
        },
      };
      if (useHttps) {
        reqOpts.servername = domain;
        reqOpts.rejectUnauthorized = !canUseDane;
      }

      const req = mod.get(reqOpts, (res) => {
        if (useHttps && canUseDane) {
          const sock = res.socket as import('node:tls').TLSSocket;
          const peerCert = sock?.getPeerCertificate?.(true);
          if (!peerCert?.raw || !verifyCertificateWithTlsa(peerCert.raw, tlsaRecords)) {
            res.resume();
            return attemptFail(new Error('DANE TLSA mismatch'));
          }
        }

        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          const nextLocation = res.headers.location;
          res.resume();
          done = true;
          let nextUrl: URL;
          try {
            nextUrl = new URL(nextLocation, `${useHttps ? 'https' : 'http'}://${hostHeader}${pathAndQuery}`);
          } catch {
            return attemptFail(new Error('Invalid redirect location'));
          }
          if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
            return attemptFail(new Error('Blocked non-HTTP redirect'));
          }
          resolveTargetAddresses(nextUrl.hostname.toLowerCase(), candidateServers, {
            port: nextUrl.port ? Number(nextUrl.port) : nextUrl.protocol === 'https:' ? 443 : 80,
            dnssec: false,
            allowLocal,
          })
            .then((resolvedNext) =>
              fetchJsonFromResolvedUrl({
                url: nextUrl.toString(),
                addresses: resolvedNext.addresses.slice(0, 3),
                candidateServers,
                allowLocal,
                maxBytes,
                tryHttpFallbackOnHttpsFail: false,
                redirectsLeft: redirectsLeft - 1,
              })
            )
            .then(succeed)
            .catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          return attemptFail(new Error(`HTTP ${res.statusCode || 0}`));
        }

        let body = '';
        let size = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          size += Buffer.byteLength(chunk);
          if (size > maxBytes) {
            req.destroy();
            attemptFail(new Error('Response exceeded maximum size'));
            return;
          }
          body += chunk;
        });
        res.on('end', () => {
          if (done || completed) return;
          try {
            const parsedJson = JSON.parse(body);
            done = true;
            succeed(parsedJson);
          } catch {
            attemptFail(new Error('Invalid JSON response'));
          }
        });
        res.on('error', (err) => attemptFail(err));
      });
      req.setTimeout(
        useHttps ? REQUEST_TIMEOUT : 2400,
        () => req.destroy(new Error('Connection timeout'))
      );
      req.on('error', (err) => attemptFail(err));
    }

    function attempt() {
      if (completed) return;
      if (index >= addresses.length) {
        return fail(lastError || new Error('All connections failed (HTTPS+HTTP)'));
      }
      const ip = addresses[index++];
      const initialHttps = parsed.protocol === 'https:';
      tryProtocol(ip, initialHttps, () => {
        if (!completed && initialHttps && tryHttpFallbackOnHttpsFail && !explicitPort) {
          tryProtocol(ip, false, attempt);
        } else {
          attempt();
        }
      });
    }
    attempt();
  });
}

function fetchNostrJson(
  domain: string,
  name: string,
  addresses: string[],
  candidateServers: string[],
  allowLocal: boolean,
  tlsaRecords: TlsaData[],
  dnssecVerified: boolean
): Promise<{ names?: Record<string, string>; relays?: Record<string, string[]> }> {
  const url = `https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(name)}`;
  return fetchJsonFromResolvedUrl({
    url,
    addresses,
    candidateServers,
    allowLocal,
    tlsaRecords,
    dnssecVerified,
    maxBytes: MAX_RESPONSE_SIZE,
    tryHttpFallbackOnHttpsFail: true,
    redirectsLeft: 3,
  }) as Promise<{ names?: Record<string, string>; relays?: Record<string, string[]> }>;
}

export interface Nip05ResolveInput {
  nip05: string;
  dns: string;
  dnsServers?: string[];
  ip?: string | null;
  allowLocal?: boolean;
  dnssec?: boolean;
}

export async function resolveNip05Server(input: Nip05ResolveInput) {
  if (!input || typeof input !== 'object') throw new Error('Invalid request');
  const { nip05, dns: dnsServer, allowLocal = false, dnssec = false } = input;

  if (typeof nip05 !== 'string' || nip05.length > 320 || !/^[^@\s]+@[^@\s]+$/.test(nip05)) {
    throw new Error('Invalid NIP-05');
  }
  if (typeof dnsServer !== 'string' || !isValidDnsEndpoint(dnsServer)) {
    throw new Error('Invalid DNS server IP/endpoint');
  }

  const candidateServers = Array.isArray(input.dnsServers) && input.dnsServers.length
    ? input.dnsServers.filter((s) => typeof s === 'string' && isValidDnsEndpoint(s)).slice(0, 3)
    : [dnsServer];
  if (!candidateServers.length) {
    throw new Error('No valid DNS server endpoint');
  }

  const [name, rawDomain] = nip05.split('@');
  const username = name.toLowerCase();
  const domain = rawDomain.toLowerCase();
  const normalizedNip05 = `${username}@${domain}`;

  if (!/^[a-z0-9._-]+$/.test(username)) throw new Error('Invalid username');
  if (domain.length > 253 || domain.endsWith('.') || domain.includes('..')) {
    throw new Error('Invalid domain');
  }

  let addresses: string[] = [];
  let usedDnsServer = candidateServers[0];
  let dnssecStatus: DnssecStatus = 'unsigned';
  let tlsaRecords: TlsaData[] = [];

  if (input.ip !== undefined && input.ip !== null && input.ip !== '') {
    if (typeof input.ip !== 'string' || !isPermittedTargetIP(input.ip, allowLocal)) {
      throw new Error('Invalid or non-permitted override IP');
    }
    addresses = [input.ip];
  } else {
    const resolved = await resolveTargetAddresses(domain, candidateServers, {
      port: 443,
      dnssec,
      allowLocal,
    });
    addresses = resolved.addresses;
    usedDnsServer = resolved.usedDnsServer;
    dnssecStatus = resolved.dnssecStatus;
    tlsaRecords = resolved.tlsaRecords;
  }

  const dnssecVerified =
    dnssecStatus === 'verified' || dnssecStatus === 'ad_authenticated';

  const data = await fetchNostrJson(
    domain,
    username,
    addresses.slice(0, 3),
    candidateServers,
    allowLocal,
    tlsaRecords,
    dnssecVerified
  );
  const namesObj = (data && data.names && typeof data.names === 'object' ? data.names : {}) as Record<string, string>;
  let registered: string | undefined = namesObj[username] || namesObj[normalizedNip05];
  if (!registered) {
    for (const [k, v] of Object.entries(namesObj)) {
      const kl = k.toLowerCase();
      if (kl === username || kl === normalizedNip05) {
        registered = v;
        break;
      }
    }
  }
  let hex: string | null = null;
  if (typeof registered === 'string') {
    const trimmed = registered.trim();
    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
      hex = trimmed.toLowerCase();
    } else if (trimmed.toLowerCase().startsWith('npub1')) {
      hex = npubToHex(trimmed.toLowerCase());
    }
  }
  if (!hex) {
    throw new Error('Name not found or invalid pubkey in nostr.json');
  }

  const relays =
    data.relays && typeof data.relays === 'object'
      ? (registered && data.relays[registered]) || data.relays[hex] || []
      : [];

  return {
    valid: true,
    nip05: normalizedNip05,
    hex,
    dnsServer: usedDnsServer,
    resolvedIPs: addresses,
    dnssecStatus,
    daneActive: dnssecVerified && tlsaRecords.length > 0,
    relays,
  };
}

export async function fetchExternalJsonServer(opts: {
  url: string;
  dnsServers?: string[];
  allowLocal?: boolean;
  maxBytes?: number;
  tryHttpFallback?: boolean;
  accept?: string;
}): Promise<unknown> {
  const parsed = new URL(String(opts.url || '').trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }
  const servers =
    Array.isArray(opts.dnsServers) && opts.dnsServers.length
      ? opts.dnsServers.filter((s) => isValidDnsEndpoint(s)).slice(0, 3)
      : DEFAULT_DNS_SERVERS.map((d) => d.ip).slice(0, 3);
  const allowLocal = Boolean(opts.allowLocal);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const resolved = await resolveTargetAddresses(parsed.hostname.toLowerCase(), servers, {
    port,
    dnssec: false,
    allowLocal,
  });
  return fetchJsonFromResolvedUrl({
    url: parsed.toString(),
    addresses: resolved.addresses.slice(0, 3),
    candidateServers: servers,
    allowLocal,
    maxBytes: opts.maxBytes ?? 524288,
    tryHttpFallbackOnHttpsFail: Boolean(opts.tryHttpFallback),
    redirectsLeft: 3,
    accept: opts.accept,
  });
}

export async function checkLnurlPayServer(opts: {
  address: string;
  dnsServers?: string[];
  allowLocal?: boolean;
}) {
  const addr = String(opts.address || '').trim();
  const at = addr.lastIndexOf('@');
  if (at <= 0) throw new Error('Invalid Lightning Address');
  const user = addr.slice(0, at).trim();
  const domain = addr.slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9._+-]+$/i.test(user) || !domain || domain.includes('..')) {
    throw new Error('Invalid Lightning Address');
  }
  const url = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;
  const raw = (await fetchExternalJsonServer({
    url,
    dnsServers: opts.dnsServers,
    allowLocal: opts.allowLocal,
    maxBytes: 65536,
    tryHttpFallback: true,
  })) as Record<string, unknown>;

  if (!raw || raw.tag !== 'payRequest' || typeof raw.callback !== 'string') {
    throw new Error('Endpoint did not return valid LNURL-pay metadata');
  }
  const cbUrl = new URL(raw.callback);
  if (cbUrl.protocol !== 'https:' && cbUrl.protocol !== 'http:') {
    throw new Error('Invalid LNURL callback scheme');
  }
  return {
    valid: true,
    address: `${user}@${domain}`,
    callback: cbUrl.toString(),
    minSendable: Number(raw.minSendable) || 1000,
    maxSendable: Number(raw.maxSendable) || 100000000,
    commentAllowed: Number(raw.commentAllowed) || 0,
    allowsNostr: Boolean(raw.allowsNostr),
    nostrPubkey: typeof raw.nostrPubkey === 'string' ? raw.nostrPubkey : undefined,
    metadata: typeof raw.metadata === 'string' ? raw.metadata : '',
  };
}

export async function fetchLnurlInvoiceServer(opts: {
  callback: string;
  amountMsats: number;
  nostr?: string;
  comment?: string;
  dnsServers?: string[];
  allowLocal?: boolean;
}) {
  const cbUrl = new URL(String(opts.callback || '').trim());
  if (cbUrl.protocol !== 'https:' && cbUrl.protocol !== 'http:') {
    throw new Error('Invalid LNURL callback URL');
  }
  const amount = Math.floor(Number(opts.amountMsats));
  if (!Number.isFinite(amount) || amount < 1000) {
    throw new Error('Invalid zap amount in msats');
  }
  cbUrl.searchParams.set('amount', String(amount));
  if (opts.nostr) cbUrl.searchParams.set('nostr', opts.nostr);
  if (opts.comment) cbUrl.searchParams.set('comment', opts.comment);

  const raw = (await fetchExternalJsonServer({
    url: cbUrl.toString(),
    dnsServers: opts.dnsServers,
    allowLocal: opts.allowLocal,
    maxBytes: 65536,
    tryHttpFallback: false,
  })) as Record<string, unknown>;

  if (!raw || typeof raw.pr !== 'string' || !raw.pr.toLowerCase().startsWith('ln')) {
    throw new Error(
      typeof raw?.reason === 'string' ? raw.reason : 'LNURL callback did not return a BOLT11 invoice'
    );
  }
  return {
    pr: raw.pr,
    routes: Array.isArray(raw.routes) ? raw.routes : [],
    verify: typeof raw.verify === 'string' ? raw.verify : undefined,
  };
}

export function sanitizeDomain(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .split('?')[0]
    .replace(/\.$/, '');
  if (!cleaned || cleaned.length > 253 || cleaned.includes('..')) {
    throw new Error('Invalid domain name');
  }
  if (!/^[a-z0-9]([a-z0-9-._]*[a-z0-9])?$/.test(cleaned)) {
    throw new Error('Invalid characters in domain');
  }
  return cleaned;
}

export interface TxtResolveOptions {
  fallbackDoh?: boolean;
  dohTemplate?: string;
  dnssec?: boolean;
  noCache?: boolean;
}

// Primary TXT resolution: races configured HNS/DNS/ENS IP(s) concurrently in waves
// so an offline primary IP never adds 1.8s+ per-server latency.
// DNSSEC is OFF by default for TXT records, and DoH is only used if fallbackDoh=true.
export async function resolveDnsTxtServer(
  rawDomain: string,
  dnsServerList: string[] = DEFAULT_DNS_SERVERS.map((d) => d.ip),
  dohTemplateOrOpts?: string | TxtResolveOptions
): Promise<{
  domain: string;
  records: string[];
  source: string;
  dnsServer?: string;
  dnssecStatus?: DnssecStatus;
}> {
  const domain = sanitizeDomain(rawDomain);
  const opts: TxtResolveOptions =
    typeof dohTemplateOrOpts === 'string'
      ? { dohTemplate: dohTemplateOrOpts, fallbackDoh: false }
      : dohTemplateOrOpts || {};

  const validServers = Array.from(
    new Set(dnsServerList.filter((srv) => isValidDnsEndpoint(srv)))
  );
  const cacheKey = `${domain}|${opts.dnssec ? '1' : '0'}|${validServers.slice(0, 4).join(',')}`;
  if (!opts.noCache) {
    const cached = SERVER_TXT_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < SERVER_TXT_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  // 1. Concurrent hedged UDP/TCP DNS queries straight to configured HNS/DNS/ENS IP(s)
  for (let i = 0; i < validServers.length; i += 4) {
    const wave = validServers.slice(i, i + 4);
    try {
      const hit = await Promise.any(
        wave.map(async (srv) => {
          const res = await queryRecordsWithDnssec(
            srv,
            domain,
            DNS_TYPE.TXT,
            Boolean(opts.dnssec),
            { timeoutMs: 1200 }
          );
          if (opts.dnssec && res.dnssecStatus === 'failed') {
            throw new Error('DNSSEC failed');
          }
          const records = res.records
            .map((r) => (Array.isArray(r.value) ? r.value.join('') : ''))
            .filter(Boolean);
          if (!records.length) {
            throw new Error('No TXT records');
          }
          return {
            domain,
            records,
            source: 'dns',
            dnsServer: srv,
            dnssecStatus: res.dnssecStatus,
          };
        })
      );
      if (SERVER_TXT_CACHE.size > 400) SERVER_TXT_CACHE.clear();
      SERVER_TXT_CACHE.set(cacheKey, { result: hit, ts: Date.now() });
      return hit;
    } catch {
      // Try next wave of configured DNS IPs
    }
  }

  // 2. Optional DoH fallback only when explicitly enabled
  if (opts.fallbackDoh) {
    const rawTpl =
      opts.dohTemplate && opts.dohTemplate.startsWith('https://')
        ? opts.dohTemplate.trim()
        : 'https://api.web3dns.net/?name=';
    const cb = String(Date.now());
    let dohUrl = '';
    if (rawTpl.includes('${')) {
      dohUrl = rawTpl
        .replace('${encodeURIComponent(domain)}', encodeURIComponent(domain))
        .replace('${cacheBuster}', cb)
        .replace('${domain}', encodeURIComponent(domain));
    } else {
      try {
        const u = new URL(rawTpl);
        u.searchParams.set('name', domain);
        u.searchParams.set('type', 'TXT');
        u.searchParams.set('_', cb);
        dohUrl = u.toString();
      } catch {
        dohUrl = `https://api.web3dns.net/?name=${encodeURIComponent(domain)}&type=TXT&_=${cb}`;
      }
    }

    try {
      const parsedUrl = new URL(dohUrl);
      if (parsedUrl.protocol === 'https:') {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 5000);
        const resp = await fetch(dohUrl, {
          headers: { Accept: 'application/dns-json' },
          signal: controller.signal,
        });
        clearTimeout(t);
        if (resp.ok) {
          const json = (await resp.json()) as {
            Answer?: Array<{ type: number; data: string }>;
          };
          if (Array.isArray(json.Answer)) {
            const records = json.Answer.filter((a) => a.type === 16)
              .map((a) => String(a.data || '').replace(/^"|"$/g, '').replace(/"\s*"/g, ''))
              .filter(Boolean);
            if (records.length) {
              return { domain, records, source: 'doh', dnsServer: parsedUrl.hostname };
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return { domain, records: [], source: 'none' };
}

// ---------- Relay Host Resolution + letsdane DNSSEC / DANE Check ----------
export interface RelayResolveInput {
  url: string;
  dnsServers?: string[];
  dnssec?: boolean;
  allowLocal?: boolean;
}

export interface RelayResolveResult {
  valid: boolean;
  url: string;
  protocol: 'wss:' | 'ws:';
  host: string;
  port: number;
  pathname: string;
  addresses: string[];
  dnsServer?: string;
  dnssecStatus: DnssecStatus;
  tlsaRecords: Array<{
    usage: number;
    selector: number;
    matchingType: number;
    fingerprintHex: string;
  }>;
  _rawTlsa?: TlsaData[];
  error?: string;
}

export async function resolveRelayServer(
  input: RelayResolveInput
): Promise<RelayResolveResult> {
  const parsed = new URL(String(input.url || '').trim());
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error('Relay URL must use wss:// or ws://');
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'wss:'
      ? 443
      : 80;
  const pathname = (parsed.pathname || '/') + (parsed.search || '');
  const allowLocal = Boolean(input.allowLocal);
  const dnssec = Boolean(input.dnssec);

  // If the relay host itself is already an IP literal
  if (net.isIP(host) !== 0) {
    if (!isPermittedTargetIP(host, allowLocal)) {
      throw new Error('Relay IP address is not permitted');
    }
    return {
      valid: true,
      url: parsed.toString(),
      protocol: parsed.protocol,
      host,
      port,
      pathname,
      addresses: [host],
      dnssecStatus: 'unsigned',
      tlsaRecords: [],
    };
  }

  const servers =
    Array.isArray(input.dnsServers) && input.dnsServers.length
      ? input.dnsServers
      : DEFAULT_DNS_SERVERS.map((d) => d.ip);

  const validServers = servers.filter((srv) => isValidDnsEndpoint(srv));
  let lastError = 'Relay host resolution failed';
  for (let i = 0; i < validServers.length; i += 3) {
    const wave = validServers.slice(i, i + 3);
    try {
      const winner = await Promise.any(
        wave.map(async (srv) => {
          const res = await resolveHostViaDnsServer({
            domain: host,
            dnsServer: srv,
            port,
            dnssec,
            allowLocal,
          });
          return { srv, res };
        })
      );
      return {
        valid: true,
        url: parsed.toString(),
        protocol: parsed.protocol,
        host,
        port,
        pathname,
        addresses: winner.res.addresses,
        dnsServer: winner.srv,
        dnssecStatus: winner.res.dnssecStatus,
        tlsaRecords: winner.res.tlsaRecords.map((t) => ({
          usage: t.usage,
          selector: t.selector,
          matchingType: t.matchingType,
          fingerprintHex: t.certData.toString('hex'),
        })),
        _rawTlsa: winner.res.tlsaRecords,
      };
    } catch (aggErr) {
      const errs = aggErr instanceof AggregateError ? aggErr.errors : [aggErr];
      for (const e of errs) {
        lastError = e instanceof Error ? e.message : String(e);
        if (dnssec && lastError.includes('DNSSEC verification failed')) {
          return {
            valid: false,
            url: parsed.toString(),
            protocol: parsed.protocol,
            host,
            port,
            pathname,
            addresses: [],
            dnssecStatus: 'failed',
            tlsaRecords: [],
            error: lastError,
          };
        }
      }
    }
  }

  return {
    valid: false,
    url: parsed.toString(),
    protocol: parsed.protocol,
    host,
    port,
    pathname,
    addresses: [],
    dnssecStatus: 'unsigned',
    tlsaRecords: [],
    error: lastError,
  };
}

export function buildWsServerVerifyCallback(tlsaRecords: TlsaData[]) {
  return (hostname: string, cert: { raw?: Buffer; subject?: { CN?: string } }) => {
    if (tlsaRecords.length > 0 && cert?.raw) {
      if (verifyCertificateWithTlsa(cert.raw, tlsaRecords)) {
        return undefined;
      }
      return new Error(`DANE TLSA mismatch for ${hostname}`);
    }
    return undefined;
  };
}

// ---------- ENS JSON-RPC + DNS Bridge Resolution ----------
function abiEncodeString(str: string): string {
  const utf8 = Buffer.from(str, 'utf8');
  const lenHex = utf8.length.toString(16).padStart(64, '0');
  const paddedLen = Math.ceil(utf8.length / 32) * 32 || 32;
  const data = Buffer.alloc(paddedLen);
  utf8.copy(data);
  return lenHex + data.toString('hex');
}

function abiDecodeString(hex: string): string | null {
  const clean = hex.replace(/^0x/, '');
  if (clean.length < 128) return null;
  const offset = parseInt(clean.slice(0, 64), 16) * 2;
  if (Number.isNaN(offset) || clean.length < offset + 64) return null;
  const len = parseInt(clean.slice(offset, offset + 64), 16);
  if (Number.isNaN(len) || len === 0) return null;
  const start = offset + 64;
  const end = start + len * 2;
  if (clean.length < end) return null;
  return Buffer.from(clean.slice(start, end), 'hex').toString('utf8');
}

async function ethCall(to: string, data: string): Promise<string | null> {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_call',
    params: [{ to, data }, 'latest'],
  });
  for (const endpoint of ENS_RPC_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: string; error?: unknown };
      if (json.result && typeof json.result === 'string' && !json.error) {
        return json.result;
      }
    } catch {
      // Try next RPC
    }
  }
  return null;
}

export interface EnsResolutionResult {
  name: string;
  resolver: string | null;
  ethAddress: string | null;
  textRecords: Record<string, string>;
  nostrPubkey: string | null;
  dnsTxtRecords?: string[];
  dnsServer?: string;
}

export async function resolveEnsServer(
  rawName: string,
  dnsServers: string[] = DEFAULT_DNS_SERVERS.map((d) => d.ip)
): Promise<EnsResolutionResult> {
  const name = sanitizeDomain(rawName);
  if (!name.endsWith('.eth')) {
    throw new Error('ENS names must end in .eth');
  }

  // Query configured HNS/DNS/ENS IP for TXT records in parallel with ENS Registry RPC
  const dnsTxtPromise = resolveDnsTxtServer(name, dnsServers, { fallbackDoh: false }).catch(
    () => ({ domain: name, records: [] as string[], source: 'none', dnsServer: undefined })
  );

  const node = ensNamehash(name).replace(/^0x/, '');
  const resolverSelector = keccak256Hex('resolver(bytes32)').slice(0, 8);
  const resolverCall = await ethCall(ENS_REGISTRY_ADDRESS, '0x' + resolverSelector + node);

  if (!resolverCall || resolverCall === '0x' || /^0x0+$/.test(resolverCall)) {
    const dnsTxt = await dnsTxtPromise;
    return {
      name,
      resolver: null,
      ethAddress: null,
      textRecords: {},
      nostrPubkey: null,
      dnsTxtRecords: dnsTxt.records,
      dnsServer: dnsTxt.dnsServer,
    };
  }

  const resolverAddr = '0x' + resolverCall.slice(-40);
  if (/^0x0+$/.test(resolverAddr)) {
    const dnsTxt = await dnsTxtPromise;
    return {
      name,
      resolver: null,
      ethAddress: null,
      textRecords: {},
      nostrPubkey: null,
      dnsTxtRecords: dnsTxt.records,
      dnsServer: dnsTxt.dnsServer,
    };
  }

  const addrSelector = keccak256Hex('addr(bytes32)').slice(0, 8);
  const textSelector = keccak256Hex('text(bytes32,string)').slice(0, 8);
  const textKeys = [
    'nostr',
    'nip05',
    'url',
    'avatar',
    'description',
    'com.twitter',
    'com.github',
    'email',
  ];

  const addrPromise = ethCall(resolverAddr, '0x' + addrSelector + node);
  const textPromises = textKeys.map(async (k) => {
    const data =
      '0x' +
      textSelector +
      node +
      '0000000000000000000000000000000000000000000000000000000000000040' +
      abiEncodeString(k);
    const res = await ethCall(resolverAddr, data);
    const decoded = res ? abiDecodeString(res) : null;
    return [k, decoded] as const;
  });

  const [addrRaw, dnsTxt, ...textEntries] = await Promise.all([
    addrPromise,
    dnsTxtPromise,
    ...textPromises,
  ]);
  const ethAddress =
    addrRaw && addrRaw.length >= 42 && !/^0x0+$/.test('0x' + addrRaw.slice(-40))
      ? '0x' + addrRaw.slice(-40)
      : null;

  const textRecords: Record<string, string> = {};
  for (const [k, v] of textEntries) {
    if (v && v.trim()) textRecords[k] = v.trim();
  }

  return {
    name,
    resolver: resolverAddr,
    ethAddress,
    textRecords,
    nostrPubkey: textRecords.nostr || null,
    dnsTxtRecords: dnsTxt.records,
    dnsServer: dnsTxt.dnsServer,
  };
}

export { crypto as _nodeCrypto };

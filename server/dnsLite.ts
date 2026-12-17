import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';

export const DNS_TYPE = {
  A: 1,
  NS: 2,
  CNAME: 5,
  TXT: 16,
  AAAA: 28,
  OPT: 41,
  DS: 43,
  RRSIG: 46,
  DNSKEY: 48,
  TLSA: 52,
} as const;

export type DnssecStatus = 'verified' | 'ad_authenticated' | 'unsigned' | 'failed';

export interface ParsedDnsEndpoint {
  ip: string;
  port: number;
  raw: string;
}

export interface DnsQuestion {
  name: string;
  type: number;
  class: number;
}

export interface RrsigData {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature: Buffer;
  signedHeader: Buffer;
}

export interface DnskeyData {
  flags: number;
  protocol: number;
  algorithm: number;
  publicKey: Buffer;
  keyTag: number;
  rdata: Buffer;
}

export interface DsData {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: Buffer;
}

export interface TlsaData {
  usage: number;
  selector: number;
  matchingType: number;
  certData: Buffer;
}

export interface DecodedRecord {
  name: string;
  type: number;
  class: number;
  ttl: number;
  rdata: Buffer;
  value?: string | string[] | RrsigData | DnskeyData | DsData | TlsaData;
}

export interface DecodedDnsPacket {
  id: number;
  flags: number;
  qr: boolean;
  tc: boolean;
  rd: boolean;
  ra: boolean;
  ad: boolean;
  cd: boolean;
  rcode: number;
  questions: DnsQuestion[];
  answers: DecodedRecord[];
  authorities: DecodedRecord[];
  additionals: DecodedRecord[];
}

export function parseDnsEndpoint(rawInput: string): ParsedDnsEndpoint | null {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;

  let ip = raw;
  let port = 53;

  // Bracketed IPv6 with optional port: [::1]:5350
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return null;
    ip = raw.slice(1, closeIdx);
    const rest = raw.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      const p = Number(rest.slice(1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    } else if (rest.length > 0) {
      return null;
    }
  } else if (net.isIP(raw) === 0) {
    // IPv4:port
    const lastColon = raw.lastIndexOf(':');
    if (lastColon <= 0) return null;
    ip = raw.slice(0, lastColon);
    const p = Number(raw.slice(lastColon + 1));
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    port = p;
  }

  if (net.isIP(ip) === 0) return null;
  return { ip, port, raw: port === 53 ? ip : net.isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}` };
}

export function encodeDnsName(name: string): Buffer {
  const clean = name.trim().toLowerCase().replace(/\.$/, '');
  if (!clean) return Buffer.from([0]);
  const labels = clean.split('.').filter(Boolean);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const b = Buffer.from(label, 'utf8');
    if (b.length === 0 || b.length > 63) {
      throw new Error(`Invalid DNS label length: ${label}`);
    }
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

export function decodeDnsName(
  packet: Buffer,
  startOffset: number
): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = startOffset;
  let jumped = false;
  let nextOffset = startOffset;
  let guard = 0;

  while (offset < packet.length) {
    if (++guard > 128) {
      throw new Error('DNS name compression loop');
    }
    const len = packet[offset];
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) throw new Error('Truncated DNS pointer');
      const ptr = ((len & 0x3f) << 8) | packet[offset + 1];
      if (!jumped) nextOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    if ((len & 0xc0) !== 0) {
      throw new Error('Invalid DNS label bits');
    }
    offset += 1;
    if (offset + len > packet.length) throw new Error('Truncated DNS label');
    labels.push(packet.subarray(offset, offset + len).toString('utf8'));
    offset += len;
    if (!jumped) nextOffset = offset;
  }

  return { name: labels.join('.').toLowerCase(), nextOffset };
}

export function encodeDnsQuery(opts: {
  id: number;
  name: string;
  qtype: number;
  dnssecOk?: boolean;
  udpSize?: number;
}): Buffer {
  const qname = encodeDnsName(opts.name);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(opts.id & 0xffff, 0);
  // RD=1 (0x0100)
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(0, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(opts.dnssecOk ? 1 : 0, 10); // ARCOUNT

  const questionFooter = Buffer.alloc(4);
  questionFooter.writeUInt16BE(opts.qtype, 0);
  questionFooter.writeUInt16BE(1, 2); // IN class

  if (!opts.dnssecOk) {
    return Buffer.concat([header, qname, questionFooter]);
  }

  // EDNS0 OPT RR (type=41, UDP payload=4096, extended RCODE+DO=0x00008000)
  const opt = Buffer.alloc(11);
  opt[0] = 0; // root name
  opt.writeUInt16BE(DNS_TYPE.OPT, 1);
  opt.writeUInt16BE(opts.udpSize || 4096, 3);
  opt.writeUInt32BE(0x00008000, 5); // DO bit = 1
  opt.writeUInt16BE(0, 9); // RDLEN = 0

  return Buffer.concat([header, qname, questionFooter, opt]);
}

export function computeDnskeyTag(rdata: Buffer): number {
  let ac = 0;
  for (let i = 0; i < rdata.length; i++) {
    ac += (i & 1) === 1 ? rdata[i] : rdata[i] << 8;
  }
  ac += (ac >>> 16) & 0xffff;
  return ac & 0xffff;
}

function formatIpv6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(bytes.readUInt16BE(i).toString(16));
  }
  return groups.join(':');
}

function parseRdata(
  packet: Buffer,
  type: number,
  rdataStart: number,
  rdlen: number
): DecodedRecord['value'] {
  const rdata = packet.subarray(rdataStart, rdataStart + rdlen);
  if (type === DNS_TYPE.A && rdlen === 4) {
    return `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
  }
  if (type === DNS_TYPE.AAAA && rdlen === 16) {
    return formatIpv6(rdata);
  }
  if (type === DNS_TYPE.CNAME || type === DNS_TYPE.NS) {
    return decodeDnsName(packet, rdataStart).name;
  }
  if (type === DNS_TYPE.TXT) {
    const chunks: string[] = [];
    let pos = 0;
    while (pos < rdata.length) {
      const len = rdata[pos++];
      if (pos + len > rdata.length) break;
      chunks.push(rdata.subarray(pos, pos + len).toString('utf8'));
      pos += len;
    }
    return chunks;
  }
  if (type === DNS_TYPE.DNSKEY && rdlen >= 4) {
    const flags = rdata.readUInt16BE(0);
    const protocol = rdata[2];
    const algorithm = rdata[3];
    const publicKey = Buffer.from(rdata.subarray(4));
    return {
      flags,
      protocol,
      algorithm,
      publicKey,
      keyTag: computeDnskeyTag(rdata),
      rdata: Buffer.from(rdata),
    };
  }
  if (type === DNS_TYPE.DS && rdlen >= 4) {
    return {
      keyTag: rdata.readUInt16BE(0),
      algorithm: rdata[2],
      digestType: rdata[3],
      digest: Buffer.from(rdata.subarray(4)),
    };
  }
  if (type === DNS_TYPE.TLSA && rdlen >= 3) {
    return {
      usage: rdata[0],
      selector: rdata[1],
      matchingType: rdata[2],
      certData: Buffer.from(rdata.subarray(3)),
    };
  }
  if (type === DNS_TYPE.RRSIG && rdlen >= 19) {
    const typeCovered = rdata.readUInt16BE(0);
    const algorithm = rdata[2];
    const labels = rdata[3];
    const originalTtl = rdata.readUInt32BE(4);
    const expiration = rdata.readUInt32BE(8);
    const inception = rdata.readUInt32BE(12);
    const keyTag = rdata.readUInt16BE(16);
    const signerOffsetInPacket = rdataStart + 18;
    const signerDecoded = decodeDnsName(packet, signerOffsetInPacket);
    const sigStart = signerDecoded.nextOffset - rdataStart;
    const canonicalSigner = encodeDnsName(signerDecoded.name);
    const fixed18 = rdata.subarray(0, 18);
    return {
      typeCovered,
      algorithm,
      labels,
      originalTtl,
      expiration,
      inception,
      keyTag,
      signerName: signerDecoded.name,
      signature: Buffer.from(rdata.subarray(sigStart)),
      signedHeader: Buffer.concat([fixed18, canonicalSigner]),
    };
  }
  return undefined;
}

export function decodeDnsPacket(packet: Buffer): DecodedDnsPacket {
  if (packet.length < 12) throw new Error('DNS packet too short');
  const id = packet.readUInt16BE(0);
  const flags = packet.readUInt16BE(2);
  const qdcount = packet.readUInt16BE(4);
  const ancount = packet.readUInt16BE(6);
  const nscount = packet.readUInt16BE(8);
  const arcount = packet.readUInt16BE(10);

  let offset = 12;
  const questions: DnsQuestion[] = [];
  for (let i = 0; i < qdcount; i++) {
    const decoded = decodeDnsName(packet, offset);
    offset = decoded.nextOffset;
    if (offset + 4 > packet.length) throw new Error('Truncated DNS question');
    questions.push({
      name: decoded.name,
      type: packet.readUInt16BE(offset),
      class: packet.readUInt16BE(offset + 2),
    });
    offset += 4;
  }

  const readSection = (count: number): DecodedRecord[] => {
    const list: DecodedRecord[] = [];
    for (let i = 0; i < count; i++) {
      if (offset >= packet.length) break;
      const decoded = decodeDnsName(packet, offset);
      offset = decoded.nextOffset;
      if (offset + 10 > packet.length) throw new Error('Truncated DNS RR header');
      const type = packet.readUInt16BE(offset);
      const cls = packet.readUInt16BE(offset + 2);
      const ttl = packet.readUInt32BE(offset + 4);
      const rdlen = packet.readUInt16BE(offset + 8);
      offset += 10;
      if (offset + rdlen > packet.length) throw new Error('Truncated DNS RDATA');
      const rdata = Buffer.from(packet.subarray(offset, offset + rdlen));
      const value = parseRdata(packet, type, offset, rdlen);
      list.push({ name: decoded.name, type, class: cls, ttl, rdata, value });
      offset += rdlen;
    }
    return list;
  };

  const answers = readSection(ancount);
  const authorities = readSection(nscount);
  const additionals = readSection(arcount);

  return {
    id,
    flags,
    qr: (flags & 0x8000) !== 0,
    tc: (flags & 0x0200) !== 0,
    rd: (flags & 0x0100) !== 0,
    ra: (flags & 0x0080) !== 0,
    ad: (flags & 0x0020) !== 0,
    cd: (flags & 0x0010) !== 0,
    rcode: flags & 0x000f,
    questions,
    answers,
    authorities,
    additionals,
  };
}

function sendUdpQuery(
  ip: string,
  port: number,
  packet: Buffer,
  timeoutMs: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const family = net.isIP(ip) === 6 ? 'udp6' : 'udp4';
    const sock = dgram.createSocket(family);
    let done = false;
    const finish = (err?: Error, data?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else if (data) resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('DNS UDP timeout')), timeoutMs);
    sock.once('error', (e) => finish(e));
    sock.once('message', (msg) => finish(undefined, msg));
    sock.send(packet, port, ip, (err) => {
      if (err) finish(err);
    });
  });
}

function sendTcpQuery(
  ip: string,
  port: number,
  packet: Buffer,
  timeoutMs: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: ip, port });
    let done = false;
    const chunks: Buffer[] = [];
    let expectedLen = -1;

    const finish = (err?: Error, data?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else if (data) resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('DNS TCP timeout')), timeoutMs);

    sock.once('error', (e) => finish(e));
    sock.once('connect', () => {
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16BE(packet.length, 0);
      sock.write(Buffer.concat([lenBuf, packet]));
    });
    sock.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      const total = Buffer.concat(chunks);
      if (expectedLen < 0 && total.length >= 2) {
        expectedLen = total.readUInt16BE(0);
      }
      if (expectedLen >= 0 && total.length >= 2 + expectedLen) {
        finish(undefined, total.subarray(2, 2 + expectedLen));
      }
    });
  });
}

export async function queryDnsRaw(
  endpointRaw: string,
  domain: string,
  qtype: number,
  opts: { dnssecOk?: boolean; timeoutMs?: number } = {}
): Promise<DecodedDnsPacket> {
  const endpoint = parseDnsEndpoint(endpointRaw);
  if (!endpoint) throw new Error(`Invalid DNS endpoint: ${endpointRaw}`);
  const timeoutMs = opts.timeoutMs ?? 1800;
  const id = crypto.randomInt(1, 65535);
  const packet = encodeDnsQuery({
    id,
    name: domain,
    qtype,
    dnssecOk: opts.dnssecOk,
  });

  try {
    const udpResp = await sendUdpQuery(endpoint.ip, endpoint.port, packet, timeoutMs);
    const decoded = decodeDnsPacket(udpResp);
    if (!decoded.tc) return decoded;
    // Truncated: fall back to TCP DNS
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    // Avoid waiting another full timeout if UDP already timed out
    if (msg.includes('timeout')) {
      throw err;
    }
    try {
      const tcpResp = await sendTcpQuery(endpoint.ip, endpoint.port, packet, timeoutMs);
      return decodeDnsPacket(tcpResp);
    } catch {
      throw err;
    }
  }

  const tcpResp = await sendTcpQuery(endpoint.ip, endpoint.port, packet, timeoutMs);
  return decodeDnsPacket(tcpResp);
}

// ---------- Lightweight RFC 4034 / letsdane DNSSEC Verification ----------

function canonicalizeRrsigOwner(owner: string, labelsCount: number): string {
  const clean = owner.toLowerCase().replace(/\.$/, '');
  const parts = clean ? clean.split('.') : [];
  if (parts.length > labelsCount) {
    // Wildcard expansion: *.<last labelsCount labels>
    const tail = parts.slice(parts.length - labelsCount).join('.');
    return tail ? `*.${tail}` : '*';
  }
  return clean;
}

function dnskeyToCryptoKey(dnskey: DnskeyData): crypto.KeyObject | null {
  try {
    if (dnskey.algorithm === 13 && dnskey.publicKey.length === 64) {
      // ECDSAP256SHA256: uncompressed P-256 point (0x04 || X || Y)
      const spkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');
      const spki = Buffer.concat([spkiPrefix, dnskey.publicKey]);
      return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    }
    if (dnskey.algorithm === 14 && dnskey.publicKey.length === 96) {
      // ECDSAP384SHA384: uncompressed P-384 point
      const spkiPrefix = Buffer.from('3076301006072a8648ce3d020106052b8104002203620004', 'hex');
      const spki = Buffer.concat([spkiPrefix, dnskey.publicKey]);
      return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    }
    if (dnskey.algorithm === 15 && dnskey.publicKey.length === 32) {
      // ED25519
      const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
      const spki = Buffer.concat([spkiPrefix, dnskey.publicKey]);
      return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    }
    if ((dnskey.algorithm === 8 || dnskey.algorithm === 10) && dnskey.publicKey.length > 3) {
      // RFC 3110 RSA wire encoding
      let offset = 0;
      let expLen = dnskey.publicKey[offset++];
      if (expLen === 0) {
        expLen = dnskey.publicKey.readUInt16BE(offset);
        offset += 2;
      }
      const exponent = dnskey.publicKey.subarray(offset, offset + expLen);
      const modulus = dnskey.publicKey.subarray(offset + expLen);
      return crypto.createPublicKey({
        key: {
          kty: 'RSA',
          n: modulus.toString('base64url'),
          e: exponent.toString('base64url'),
        },
        format: 'jwk',
      });
    }
  } catch {
    return null;
  }
  return null;
}

export function verifyRrsigOverRrset(
  rrset: DecodedRecord[],
  rrsig: RrsigData,
  dnskey: DnskeyData,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  if (!rrset.length) return false;
  if (rrsig.algorithm !== dnskey.algorithm) return false;
  if (rrsig.keyTag !== dnskey.keyTag) return false;

  // Check signature time bounds with 5-minute skew tolerance
  const skew = 300;
  if (nowSec + skew < rrsig.inception || nowSec - skew > rrsig.expiration) {
    return false;
  }

  const keyObj = dnskeyToCryptoKey(dnskey);
  if (!keyObj) return false;

  // Sort canonical RDATA bytes per RFC 4034 Section 6.3
  const sortedRdatas = rrset
    .map((r) => Buffer.from(r.rdata))
    .sort((a, b) => Buffer.compare(a, b));

  const ownerWire = encodeDnsName(
    canonicalizeRrsigOwner(rrset[0].name, rrsig.labels)
  );

  const chunks: Buffer[] = [rrsig.signedHeader];
  for (const rdata of sortedRdatas) {
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(rrsig.typeCovered, 0);
    meta.writeUInt16BE(rrset[0].class || 1, 2);
    meta.writeUInt32BE(rrsig.originalTtl, 4);
    meta.writeUInt16BE(rdata.length, 8);
    chunks.push(ownerWire, meta, rdata);
  }
  const signedData = Buffer.concat(chunks);

  try {
    if (dnskey.algorithm === 13) {
      return crypto.verify(
        'sha256',
        signedData,
        { key: keyObj, dsaEncoding: 'ieee-p1363' },
        rrsig.signature
      );
    }
    if (dnskey.algorithm === 14) {
      return crypto.verify(
        'sha384',
        signedData,
        { key: keyObj, dsaEncoding: 'ieee-p1363' },
        rrsig.signature
      );
    }
    if (dnskey.algorithm === 15) {
      return crypto.verify(null, signedData, keyObj, rrsig.signature);
    }
    if (dnskey.algorithm === 8) {
      return crypto.verify('sha256', signedData, keyObj, rrsig.signature);
    }
    if (dnskey.algorithm === 10) {
      return crypto.verify('sha512', signedData, keyObj, rrsig.signature);
    }
  } catch {
    return false;
  }
  return false;
}

export function verifyDsMatchesDnskey(
  ownerName: string,
  ds: DsData,
  dnskey: DnskeyData
): boolean {
  if (ds.keyTag !== dnskey.keyTag || ds.algorithm !== dnskey.algorithm) {
    return false;
  }
  const hashAlg =
    ds.digestType === 1
      ? 'sha1'
      : ds.digestType === 2
        ? 'sha256'
        : ds.digestType === 4
          ? 'sha384'
          : null;
  if (!hashAlg) return false;
  const wireOwner = encodeDnsName(ownerName);
  const digest = crypto
    .createHash(hashAlg)
    .update(Buffer.concat([wireOwner, dnskey.rdata]))
    .digest();
  return digest.length === ds.digest.length && crypto.timingSafeEqual(digest, ds.digest);
}

export async function verifyRrsetDnssec(
  dnsEndpoint: string,
  domain: string,
  qtype: number,
  packet: DecodedDnsPacket
): Promise<DnssecStatus> {
  const targetName = domain.toLowerCase().replace(/\.$/, '');
  const rrset = packet.answers.filter(
    (r) => r.type === qtype && r.name.replace(/\.$/, '') === targetName
  );
  const rrsigs = packet.answers
    .filter((r) => r.type === DNS_TYPE.RRSIG && r.value)
    .map((r) => r.value as RrsigData)
    .filter((sig) => sig.typeCovered === qtype);

  if (!rrsigs.length) {
    return packet.ad ? 'ad_authenticated' : 'unsigned';
  }
  if (!rrset.length) {
    return packet.ad ? 'ad_authenticated' : 'unsigned';
  }

  const signerZone = rrsigs[0].signerName || targetName;
  try {
    const dnskeyPacket = await queryDnsRaw(dnsEndpoint, signerZone, DNS_TYPE.DNSKEY, {
      dnssecOk: true,
    });
    const keys = dnskeyPacket.answers
      .filter((r) => r.type === DNS_TYPE.DNSKEY && r.value)
      .map((r) => r.value as DnskeyData);

    if (!keys.length) {
      return packet.ad ? 'ad_authenticated' : 'failed';
    }

    // Verify leaf RRset RRSIG against zone DNSKEY
    let leafVerified = false;
    for (const sig of rrsigs) {
      const matchingKey = keys.find((k) => k.keyTag === sig.keyTag);
      if (matchingKey && verifyRrsigOverRrset(rrset, sig, matchingKey)) {
        leafVerified = true;
        break;
      }
    }
    if (!leafVerified) return 'failed';

    // Check DS linkage for non-root zones when available (prevents forged self-signed DNSKEY)
    if (signerZone.includes('.')) {
      try {
        const dsPacket = await queryDnsRaw(dnsEndpoint, signerZone, DNS_TYPE.DS, {
          dnssecOk: true,
        });
        const dsList = dsPacket.answers
          .filter((r) => r.type === DNS_TYPE.DS && r.value)
          .map((r) => r.value as DsData);
        if (dsList.length > 0) {
          const dsOk = dsList.some((ds) =>
            keys.some((k) => verifyDsMatchesDnskey(signerZone, ds, k))
          );
          if (!dsOk) return 'failed';
        }
      } catch {
        // Parent DS lookup failed on stub/local resolver; keep leaf RRSIG + AD status
      }
    }

    return 'verified';
  } catch {
    return packet.ad ? 'ad_authenticated' : 'failed';
  }
}

export async function queryRecordsWithDnssec(
  dnsEndpoint: string,
  rawDomain: string,
  qtype: number,
  checkDnssec: boolean,
  opts: { timeoutMs?: number } = {}
): Promise<{
  records: DecodedRecord[];
  dnssecStatus: DnssecStatus;
  packet: DecodedDnsPacket;
}> {
  let currentName = rawDomain.trim().toLowerCase().replace(/\.$/, '');
  let lastStatus: DnssecStatus = 'unsigned';
  let lastPacket: DecodedDnsPacket | null = null;

  for (let hop = 0; hop < 4; hop++) {
    const pkt = await queryDnsRaw(dnsEndpoint, currentName, qtype, {
      dnssecOk: checkDnssec,
      timeoutMs: opts.timeoutMs,
    });
    lastPacket = pkt;

    const direct = pkt.answers.filter((r) => r.type === qtype);
    if (direct.length > 0) {
      if (checkDnssec) {
        lastStatus = await verifyRrsetDnssec(dnsEndpoint, currentName, qtype, pkt);
      } else {
        lastStatus = pkt.ad ? 'ad_authenticated' : 'unsigned';
      }
      return { records: direct, dnssecStatus: lastStatus, packet: pkt };
    }

    const cname = pkt.answers.find((r) => r.type === DNS_TYPE.CNAME && typeof r.value === 'string');
    if (cname && typeof cname.value === 'string') {
      if (checkDnssec) {
        const cnameStatus = await verifyRrsetDnssec(
          dnsEndpoint,
          currentName,
          DNS_TYPE.CNAME,
          pkt
        );
        if (cnameStatus === 'failed') {
          return { records: [], dnssecStatus: 'failed', packet: pkt };
        }
      }
      currentName = cname.value;
      continue;
    }

    if (checkDnssec) {
      lastStatus = pkt.ad ? 'ad_authenticated' : 'unsigned';
    }
    return { records: [], dnssecStatus: lastStatus, packet: pkt };
  }

  return {
    records: [],
    dnssecStatus: lastStatus,
    packet: lastPacket || {
      id: 0,
      flags: 0,
      qr: true,
      tc: false,
      rd: true,
      ra: false,
      ad: false,
      cd: false,
      rcode: 0,
      questions: [],
      answers: [],
      authorities: [],
      additionals: [],
    },
  };
}

// ---------- DANE / TLSA Verification (RFC 6698 / letsdane) ----------

export function verifyCertificateWithTlsa(
  certDer: Buffer,
  tlsaRecords: TlsaData[]
): boolean {
  if (!tlsaRecords.length) return false;
  let spkiDer: Buffer | null = null;
  try {
    const x509 = new crypto.X509Certificate(certDer);
    spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  } catch {
    spkiDer = null;
  }

  for (const tlsa of tlsaRecords) {
    // Selector 0: Full cert DER; Selector 1: SubjectPublicKeyInfo DER
    const selected =
      tlsa.selector === 0 ? certDer : tlsa.selector === 1 ? spkiDer : null;
    if (!selected) continue;

    let candidate: Buffer;
    if (tlsa.matchingType === 0) {
      candidate = selected;
    } else if (tlsa.matchingType === 1) {
      candidate = crypto.createHash('sha256').update(selected).digest();
    } else if (tlsa.matchingType === 2) {
      candidate = crypto.createHash('sha512').update(selected).digest();
    } else {
      continue;
    }

    if (
      candidate.length === tlsa.certData.length &&
      crypto.timingSafeEqual(candidate, tlsa.certData)
    ) {
      return true;
    }
  }
  return false;
}

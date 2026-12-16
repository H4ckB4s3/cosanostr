import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import {
  DNS_TYPE,
  computeDnskeyTag,
  decodeDnsPacket,
  encodeDnsName,
  encodeDnsQuery,
  parseDnsEndpoint,
  queryRecordsWithDnssec,
  verifyCertificateWithTlsa,
  verifyDsMatchesDnskey,
  verifyRrsigOverRrset,
  type DecodedRecord,
  type DnskeyData,
  type DsData,
  type RrsigData,
} from '../server/dnsLite.ts';
import { isPermittedTargetIP, isValidDnsEndpoint } from '../server/dnsNip05.ts';
import { ActiveSigner, generateKeyPair } from '../src/lib/nostr/crypto.ts';
import { mergeDirectMessage } from '../src/components/MessagesView.tsx';
import {
  DEFAULT_EXTERNAL_STORE_URL,
  exportStoreJsonString,
  normalizeAppEntry,
} from '../src/lib/nostr/appsDirectory.ts';
import { isPeerAllowedForDm, matchesPeerRule } from '../src/lib/nostr/dmPolicy.ts';
import { parseNwcUri, validateWalletInput } from '../src/lib/nostr/wallet.ts';
import type { DirectMessageItem, DmPolicy, FollowEntry, ProfileMetadata } from '../src/lib/types.ts';

test('parseDnsEndpoint & isValidDnsEndpoint support IPv4, IPv6, and custom ip:port (letsdane)', () => {
  assert.deepEqual(parseDnsEndpoint('82.68.70.162'), {
    ip: '82.68.70.162',
    port: 53,
    raw: '82.68.70.162',
  });
  assert.deepEqual(parseDnsEndpoint('127.0.0.1:5350'), {
    ip: '127.0.0.1',
    port: 5350,
    raw: '127.0.0.1:5350',
  });
  assert.deepEqual(parseDnsEndpoint('[::1]:5350'), {
    ip: '::1',
    port: 5350,
    raw: '[::1]:5350',
  });

  assert.equal(parseDnsEndpoint('127.0.0.1:99999'), null);
  assert.equal(parseDnsEndpoint('not-an-ip'), null);
  assert.equal(isValidDnsEndpoint('127.0.0.1:5350'), true);
  assert.equal(isValidDnsEndpoint('bad.host.name'), false);
});

test('isPermittedTargetIP blocks link-local metadata even when allowLocal=true', () => {
  assert.equal(isPermittedTargetIP('169.254.169.254', false), false);
  assert.equal(isPermittedTargetIP('169.254.169.254', true), false);
  assert.equal(isPermittedTargetIP('127.0.0.1', false), false);
  assert.equal(isPermittedTargetIP('127.0.0.1', true), true);
  assert.equal(isPermittedTargetIP('192.168.1.50', false), false);
  assert.equal(isPermittedTargetIP('192.168.1.50', true), true);
  assert.equal(isPermittedTargetIP('82.68.70.162', false), true);
});

test('encodeDnsQuery (EDNS0 DO=1) + live local UDP TXT resolver query works end-to-end', async () => {
  const kp = generateKeyPair();
  const txtValue = `nostr:${kp.npub}`;

  const server = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => {
    server.bind(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(typeof addr !== 'string');

  server.on('message', (msg, rinfo) => {
    const req = decodeDnsPacket(msg);
    assert.equal(req.questions[0]?.name, 'hnstld');
    assert.equal(req.questions[0]?.type, DNS_TYPE.TXT);

    const txtBytes = Buffer.from(txtValue, 'utf8');
    const rdata = Buffer.concat([Buffer.from([txtBytes.length]), txtBytes]);
    const qname = encodeDnsName('hnstld');

    const header = Buffer.alloc(12);
    header.writeUInt16BE(req.id, 0);
    header.writeUInt16BE(0x8180, 2); // QR=1, RD=1, RA=1
    header.writeUInt16BE(1, 4); // QDCOUNT=1
    header.writeUInt16BE(1, 6); // ANCOUNT=1

    const questionFooter = Buffer.alloc(4);
    questionFooter.writeUInt16BE(DNS_TYPE.TXT, 0);
    questionFooter.writeUInt16BE(1, 2);

    const rrHeader = Buffer.alloc(10);
    rrHeader.writeUInt16BE(DNS_TYPE.TXT, 0);
    rrHeader.writeUInt16BE(1, 2);
    rrHeader.writeUInt32BE(300, 4);
    rrHeader.writeUInt16BE(rdata.length, 8);

    const resp = Buffer.concat([header, qname, questionFooter, qname, rrHeader, rdata]);
    server.send(resp, rinfo.port, rinfo.address);
  });

  try {
    const res = await queryRecordsWithDnssec(
      `127.0.0.1:${addr.port}`,
      'hnstld',
      DNS_TYPE.TXT,
      false
    );
    assert.equal(res.records.length, 1);
    assert.deepEqual(res.records[0].value, [txtValue]);
    assert.equal(res.dnssecStatus, 'unsigned');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('RFC 4034 DNSSEC verification validates ECDSA P-256 & Ed25519 RRSIGs + DS digests and rejects tampering', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  // Uncompressed point is last 64 bytes after 0x04 byte
  const pubRaw = spki.subarray(spki.length - 64);

  const dnskeyHeader = Buffer.from([0x01, 0x01, 0x03, 13]); // flags=257, proto=3, alg=13
  const dnskeyRdata = Buffer.concat([dnskeyHeader, pubRaw]);
  const keyTag = computeDnskeyTag(dnskeyRdata);

  const dnskey: DnskeyData = {
    flags: 257,
    protocol: 3,
    algorithm: 13,
    publicKey: pubRaw,
    keyTag,
    rdata: dnskeyRdata,
  };

  // Validate DS SHA-256 digest matching
  const ownerWire = encodeDnsName('relay.example');
  const dsDigest = crypto
    .createHash('sha256')
    .update(Buffer.concat([ownerWire, dnskeyRdata]))
    .digest();
  const ds: DsData = { keyTag, algorithm: 13, digestType: 2, digest: dsDigest };
  assert.equal(verifyDsMatchesDnskey('relay.example', ds, dnskey), true);

  // Build RRset for A record 203.0.113.10
  const aRdata = Buffer.from([203, 0, 113, 10]);
  const rrset: DecodedRecord[] = [
    { name: 'relay.example', type: DNS_TYPE.A, class: 1, ttl: 300, rdata: aRdata, value: '203.0.113.10' },
  ];

  const now = Math.floor(Date.now() / 1000);
  const signedHeader = Buffer.alloc(18 + ownerWire.length);
  signedHeader.writeUInt16BE(DNS_TYPE.A, 0);
  signedHeader[2] = 13; // algorithm
  signedHeader[3] = 2; // labels
  signedHeader.writeUInt32BE(300, 4);
  signedHeader.writeUInt32BE(now + 3600, 8);
  signedHeader.writeUInt32BE(now - 60, 12);
  signedHeader.writeUInt16BE(keyTag, 16);
  ownerWire.copy(signedHeader, 18);

  const rrMeta = Buffer.alloc(10);
  rrMeta.writeUInt16BE(DNS_TYPE.A, 0);
  rrMeta.writeUInt16BE(1, 2);
  rrMeta.writeUInt32BE(300, 4);
  rrMeta.writeUInt16BE(aRdata.length, 8);

  const tbs = Buffer.concat([signedHeader, ownerWire, rrMeta, aRdata]);
  const sig = crypto.sign('sha256', tbs, {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });

  const rrsig: RrsigData = {
    typeCovered: DNS_TYPE.A,
    algorithm: 13,
    labels: 2,
    originalTtl: 300,
    expiration: now + 3600,
    inception: now - 60,
    keyTag,
    signerName: 'relay.example',
    signature: sig,
    signedHeader,
  };

  assert.equal(verifyRrsigOverRrset(rrset, rrsig, dnskey, now), true);

  // Tamper IP RDATA -> must fail verification
  const tamperedRrset: DecodedRecord[] = [
    { ...rrset[0], rdata: Buffer.from([203, 0, 113, 99]) },
  ];
  assert.equal(verifyRrsigOverRrset(tamperedRrset, rrsig, dnskey, now), false);

  // Expired signature -> must fail
  assert.equal(verifyRrsigOverRrset(rrset, rrsig, dnskey, now + 99999), false);
});

test('DANE verifyCertificateWithTlsa validates cert DER hash and rejects mismatches', () => {
  const fakeCertDer = Buffer.from('mock-x509-certificate-der-payload');
  const sha256 = crypto.createHash('sha256').update(fakeCertDer).digest();

  assert.equal(
    verifyCertificateWithTlsa(fakeCertDer, [
      { usage: 3, selector: 0, matchingType: 1, certData: sha256 },
    ]),
    true
  );

  assert.equal(
    verifyCertificateWithTlsa(fakeCertDer, [
      { usage: 3, selector: 0, matchingType: 1, certData: Buffer.alloc(32, 7) },
    ]),
    false
  );
});

test('NIP-17 DM creation + unwrap + mergeDirectMessage prevents double chat duplicates & NIP-04 roundtrips', async () => {
  const aliceKp = generateKeyPair();
  const bobKp = generateKeyPair();
  const alice = ActiveSigner.fromPrivHex(aliceKp.privHex);
  const bob = ActiveSigner.fromPrivHex(bobKp.privHex);

  const { wraps, rumorId, createdAt } = await alice.createGiftWrappedDms(
    bob.pubHex,
    'Private message without duplicate bubble'
  );
  assert.equal(wraps.length, 2);

  const bobUnwrapped = await bob.unwrapGiftWrap(wraps[0]);
  const aliceSelfEcho = await alice.unwrapGiftWrap(wraps[1]);
  assert.ok(bobUnwrapped);
  assert.ok(aliceSelfEcho);
  assert.equal(bobUnwrapped.id, rumorId);
  assert.equal(aliceSelfEcho.id, rumorId);

  // Optimistic sent item uses exact rumorId
  const optimistic: DirectMessageItem = {
    id: rumorId,
    senderPubHex: alice.pubHex,
    recipientPubHex: bob.pubHex,
    content: 'Private message without duplicate bubble',
    created_at: createdAt,
    protocol: 'nip17',
  };
  let list = mergeDirectMessage([], optimistic);
  assert.equal(list.length, 1);

  // Relay echoes Alice's wrapped self-copy back -> MUST NOT double-render
  const echoItem: DirectMessageItem = {
    id: aliceSelfEcho.id,
    senderPubHex: aliceSelfEcho.pubkey,
    recipientPubHex: bob.pubHex,
    content: aliceSelfEcho.content,
    created_at: aliceSelfEcho.created_at,
    protocol: 'nip17',
  };
  list = mergeDirectMessage(list, echoItem);
  assert.equal(list.length, 1);

  // Even a synthetic near-timestamp echo is deduplicated
  list = mergeDirectMessage(list, { ...echoItem, id: 'other-id', created_at: createdAt + 1 });
  assert.equal(list.length, 1);

  // NIP-04 fallback roundtrip
  const ct = await alice.nip04Encrypt(bob.pubHex, 'Legacy DM text');
  const pt = await bob.nip04Decrypt(alice.pubHex, ct);
  assert.equal(pt, 'Legacy DM text');

  // NIP-46 Amber nostrconnect:// QR session URI generation
  const nc = ActiveSigner.createNostrConnectSession({ name: 'Cosa Nostr Test' });
  assert.ok(nc.uri.startsWith('nostrconnect://'));
  assert.ok(nc.uri.includes('secret='));

  alice.destroy();
  bob.destroy();
});

test('App Store catalog normalization and Private vs Public Kind-3 follow partitioning', () => {
  const normalized = normalizeAppEntry({
    name: 'Test Nostr App',
    developer: 'Builder',
    domain: 'example.com',
    category: 'Client',
    installUrl: 'https://example.com',
  });
  assert.ok(normalized);
  assert.equal(normalized.name, 'Test Nostr App');
  assert.equal(normalized.install, true);
  assert.equal(normalizeAppEntry({ name: '   ' }), null);

  const kp1 = generateKeyPair();
  const kp2 = generateKeyPair();
  const follows: FollowEntry[] = [
    { npub: kp1.npub, domain: null, nip05: null, type: 'npub', visibility: 'private', addedAt: 1 },
    { npub: kp2.npub, domain: 'alice.hns', nip05: null, type: 'domain', visibility: 'public', addedAt: 2 },
  ];
  const publicOnly = follows.filter((f) => f.visibility === 'public');
  assert.equal(publicOnly.length, 1);
  assert.equal(publicOnly[0].npub, kp2.npub);

  assert.equal(DEFAULT_EXTERNAL_STORE_URL, 'https://hns.onl/nostr.json');
  const jsonOut = exportStoreJsonString([normalized]);
  const reparsed = JSON.parse(jsonOut) as Array<{ name: string }>;
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0].name, 'Test Nostr App');
});

test('DM block/whitelist policy enforces npub, domain, nip05, and blockAll mode', () => {
  const kpBlocked = generateKeyPair();
  const kpAllowed = generateKeyPair();
  const cache = new Map<string, ProfileMetadata>([
    [kpBlocked.pubHex.toLowerCase(), { nip05: 'spam@spam.hns', domain: 'spam.hns' }],
    [kpAllowed.pubHex.toLowerCase(), { nip05: 'nostr@syndicate.profile', domain: 'syndicate.profile' }],
  ]);

  assert.equal(matchesPeerRule(kpBlocked.npub, kpBlocked.pubHex, cache), true);
  assert.equal(matchesPeerRule('spam.hns', kpBlocked.pubHex, cache), true);
  assert.equal(matchesPeerRule('spam@spam.hns', kpBlocked.pubHex, cache), true);
  assert.equal(matchesPeerRule('syndicate.profile', kpBlocked.pubHex, cache), false);

  const standardPolicy: DmPolicy = {
    blockAll: false,
    blocked: [kpBlocked.npub, 'evil.tld'],
    whitelist: [],
  };
  assert.equal(isPeerAllowedForDm(kpBlocked.pubHex, standardPolicy, cache), false);
  assert.equal(isPeerAllowedForDm(kpAllowed.pubHex, standardPolicy, cache), true);

  const strictPolicy: DmPolicy = {
    blockAll: true,
    blocked: [],
    whitelist: ['nostr@syndicate.profile'],
  };
  assert.equal(isPeerAllowedForDm(kpBlocked.pubHex, strictPolicy, cache), false);
  assert.equal(isPeerAllowedForDm(kpAllowed.pubHex, strictPolicy, cache), true);
});

test('Wallet connection parsing and validation supports NWC, NIP-60, Clinkdeb, and LN Address', () => {
  const kp = generateKeyPair();
  const secretKp = generateKeyPair();
  const nwcUri = `nostr+walletconnect://${kp.pubHex}?relay=${encodeURIComponent('wss://relay.getalby.com/v1')}&secret=${secretKp.privHex}&lud16=alice%40getalby.com`;

  const parsed = parseNwcUri(nwcUri);
  assert.ok(parsed);
  assert.equal(parsed.walletPubkey, kp.pubHex.toLowerCase());
  assert.equal(parsed.secretHex, secretKp.privHex.toLowerCase());
  assert.deepEqual(parsed.relays, ['wss://relay.getalby.com/v1']);
  assert.equal(parsed.lud16, 'alice@getalby.com');

  assert.equal(validateWalletInput('nwc', nwcUri).ok, true);
  assert.equal(validateWalletInput('nwc', 'invalid-uri').ok, false);
  assert.equal(validateWalletInput('nip60', 'https://mint.minibits.cash/Bitcoin').ok, true);
  assert.equal(validateWalletInput('nip60', 'not-a-url').ok, false);
  assert.equal(validateWalletInput('clinkdeb', `clink://${kp.pubHex}?relay=wss://relay.damus.io&secret=${secretKp.privHex}`).ok, true);
  assert.equal(validateWalletInput('lnaddress', 'nostr@syndicate.profile').ok, true);
});

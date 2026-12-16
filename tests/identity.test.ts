import test from 'node:test';
import assert from 'node:assert/strict';
import { ensNamehash } from '../src/lib/identity/keccak.ts';
import {
  DEFAULT_DOH_TEMPLATE,
  buildDohTxtUrl,
  classifyIdentifier,
  extractExternalHttpLinks,
  extractNpubFromTxt,
  extractRouteTarget,
  isValidLightningAddress,
  parseTxtProfileFields,
  sanitizeExternalHttpUrl,
} from '../src/lib/identity/resolver.ts';
import { generateKeyPair } from '../src/lib/nostr/crypto.ts';
import { isPublicIP } from '../server/dnsNip05.ts';

test('EIP-137 ENS namehash matches canonical specification vectors', () => {
  assert.equal(
    ensNamehash(''),
    '0x0000000000000000000000000000000000000000000000000000000000000000'
  );
  assert.equal(
    ensNamehash('eth'),
    '0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae'
  );
  assert.equal(
    ensNamehash('foo.eth'),
    '0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f'
  );
  // Case-insensitive normalization
  assert.equal(ensNamehash('FOO.ETH'), ensNamehash('foo.eth'));
});

test('classifyIdentifier handles HNS TLD, HNS SLD, *.cosanostr wildcard, cosanostr/sld.tld, ICANN, ENS, NIP-05, and Bech32', () => {
  assert.equal(classifyIdentifier('hnsbroker').kind, 'hns_tld');
  assert.equal(classifyIdentifier('hnsbroker.cosanostr').kind, 'hns_tld');
  assert.equal(classifyIdentifier('hnsbroker.cosanostr').domain, 'hnsbroker');

  assert.equal(classifyIdentifier('alice.crypto').kind, 'hns_sld');
  assert.equal(classifyIdentifier('alice.crypto.cosanostr').kind, 'hns_sld');
  assert.equal(classifyIdentifier('alice.crypto.cosanostr').domain, 'alice.crypto');

  assert.equal(classifyIdentifier('cosanostr/alice.crypto').kind, 'hns_sld');
  assert.equal(classifyIdentifier('cosanostr/alice.crypto').domain, 'alice.crypto');
  assert.equal(classifyIdentifier('https://gateway.local/cosanostr/hnsbroker').domain, 'hnsbroker');

  assert.equal(classifyIdentifier('example.com').kind, 'icann');
  assert.equal(classifyIdentifier('alice.example.com').kind, 'icann');

  assert.equal(classifyIdentifier('vitalik.eth').kind, 'ens');
  assert.equal(classifyIdentifier('vitalik.eth.cosanostr').kind, 'ens');
  assert.equal(classifyIdentifier('vitalik.eth.cosanostr').domain, 'vitalik.eth');
  assert.equal(classifyIdentifier('jack@cash.app').kind, 'nip05');

  const kp = generateKeyPair();
  assert.equal(classifyIdentifier(kp.npub).kind, 'npub');
  assert.equal(classifyIdentifier(`nostr:${kp.npub}`).kind, 'npub');
  assert.equal(classifyIdentifier(kp.pubHex).kind, 'hex');
});

test('extractRouteTarget resolves hnstld.cosanostr, cosanostr/sld.tld, and SPA views', () => {
  assert.deepEqual(
    extractRouteTarget({ hostname: 'hnstld.cosanostr', pathname: '/', search: '', hash: '' }),
    { identifier: 'hnstld' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'sld.tld.cosanostr', pathname: '/', search: '', hash: '' }),
    { identifier: 'sld.tld' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'vitalik.eth.cosanostr', pathname: '/', search: '', hash: '' }),
    { identifier: 'vitalik.eth' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'cosanostr', pathname: '/sld.tld', search: '', hash: '' }),
    { identifier: 'sld.tld' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'localhost', pathname: '/cosanostr/sld.tld', search: '', hash: '' }),
    { identifier: 'sld.tld' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'localhost', pathname: '/apps', search: '', hash: '' }),
    { view: 'apps' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'localhost', pathname: '/settings', search: '', hash: '' }),
    { view: 'settings' }
  );
  assert.deepEqual(
    extractRouteTarget({ hostname: 'localhost', pathname: '/', search: '', hash: '' }),
    {}
  );
});

test('extractNpubFromTxt, parseTxtProfileFields (pfp/bg/socials/wallets), and DoH URL builder work cleanly', () => {
  const kp = generateKeyPair();
  const records = [
    `nostr:${kp.npub}`,
    'pfp=cdn.example.org/avatar.png',
    'bg:cdn.example.org/banner.jpg',
    'x:jack',
    'gh:octocat',
    'tg:https://t.me/nostrdev',
    'tel:+15551234567',
    'btc:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    'ln:alice@getalby.com',
    'hns:hs1qexamplehnsaddress',
    'url:javascript:alert(1)',
  ];

  assert.equal(extractNpubFromTxt(records[0]), kp.npub);
  const fields = parseTxtProfileFields(records);
  assert.equal(fields.pfp, 'https://cdn.example.org/avatar.png');
  assert.equal(fields.bg, 'https://cdn.example.org/banner.jpg');
  assert.ok(fields.socials.some((s) => s.key === 'x' && s.href === 'https://x.com/jack'));
  assert.ok(fields.socials.some((s) => s.key === 'gh' && s.href === 'https://github.com/octocat'));
  assert.ok(fields.socials.some((s) => s.key === 'tel' && s.href === 'tel:+15551234567'));
  assert.ok(!fields.socials.some((s) => s.key === 'url'));
  assert.equal(fields.wallets.length, 3);
  assert.equal(fields.ln, 'alice@getalby.com');
  assert.equal(parseTxtProfileFields(['ln=bob@syndicate.profile']).ln, 'bob@syndicate.profile');
  assert.equal(sanitizeExternalHttpUrl('javascript:alert(1)'), '');

  assert.equal(DEFAULT_DOH_TEMPLATE, 'https://api.web3dns.net/?name=');
  const builtDefault = buildDohTxtUrl(DEFAULT_DOH_TEMPLATE, 'hnsbroker');
  const parsedDefault = new URL(builtDefault);
  assert.equal(parsedDefault.origin, 'https://api.web3dns.net');
  assert.equal(parsedDefault.searchParams.get('name'), 'hnsbroker');
  assert.equal(parsedDefault.searchParams.get('type'), 'TXT');

  const builtCompat = buildDohTxtUrl('https://api.web3dns.net/', 'hnsbroker');
  const parsedCompat = new URL(builtCompat);
  assert.equal(parsedCompat.origin, 'https://api.web3dns.net');
  assert.equal(parsedCompat.searchParams.get('name'), 'hnsbroker');
  assert.equal(parsedCompat.searchParams.get('type'), 'TXT');
});

test('isValidLightningAddress and extractExternalHttpLinks support any TLD including HNS', () => {
  assert.equal(isValidLightningAddress('alice@getalby.com'), true);
  assert.equal(isValidLightningAddress('nostr@syndicate.profile'), true);
  assert.equal(isValidLightningAddress('satoshi@hnsbroker'), true);
  assert.equal(isValidLightningAddress('not-an-address'), false);
  assert.equal(isValidLightningAddress('alice@'), false);
  assert.equal(isValidLightningAddress('@domain.com'), false);

  const links = extractExternalHttpLinks(
    'Visit http://hnsbroker/ and https://syndicate.profile/.well-known/nostr.json (not javascript:alert(1))'
  );
  assert.deepEqual(links, [
    'http://hnsbroker/',
    'https://syndicate.profile/.well-known/nostr.json',
  ]);
});

test('isPublicIP rejects private, loopback, link-local, and metadata CIDR addresses', () => {
  assert.equal(isPublicIP('127.0.0.1'), false);
  assert.equal(isPublicIP('10.0.0.1'), false);
  assert.equal(isPublicIP('172.16.5.4'), false);
  assert.equal(isPublicIP('192.168.1.10'), false);
  assert.equal(isPublicIP('169.254.169.254'), false);
  assert.equal(isPublicIP('::1'), false);
  assert.equal(isPublicIP('fc00::1'), false);

  assert.equal(isPublicIP('82.68.70.162'), true);
  assert.equal(isPublicIP('1.1.1.1'), true);
  assert.equal(isPublicIP('9.9.9.9'), true);
});

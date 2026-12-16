import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ActiveSigner,
  decryptPrivateKeyVault,
  encryptPrivateKeyVault,
  generateKeyPair,
  hashPinWithSalt,
  isValidNumericPin,
  sanitizeNumericPin,
  verifyNostrEvent,
  verifyPinHash,
} from '../src/lib/nostr/crypto.ts';
import {
  DEFAULT_EXPLORE_FILTER,
  looksLikeCode,
  looksLikeEncodedBlob,
  matchesWatchKeywords,
  scoreSpam,
  shouldHideSpam,
  shouldHideWithExploreConfig,
} from '../src/lib/nostr/spam.ts';
import {
  findIdentityMentionsInPosts,
  isQuoteNotificationEvent,
} from '../src/components/NotificationsView.tsx';
import { parseNip65Relays } from '../src/lib/nostr/relays.ts';
import {
  buildNostrConnectUri,
  DEFAULT_NIP46_RELAYS,
  parseBunkerTarget,
} from '../src/lib/nostr/nip46Client.ts';
import { formatLightningAddressShort } from '../src/components/ProfileView.tsx';

test('Nostr BIP-340 Schnorr signing and verification catches tampering', async () => {
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);
  const signed = await signer.signEvent({
    kind: 1,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['t', 'cosanostr']],
    content: 'Hello Handshake & Nostr!',
  });

  assert.equal(verifyNostrEvent(signed), true);
  assert.equal(signed.pubkey, kp.pubHex);

  const tamperedContent = { ...signed, content: 'Tampered content' };
  assert.equal(verifyNostrEvent(tamperedContent), false);

  const tamperedSig = {
    ...signed,
    sig: '0'.repeat(128),
  };
  assert.equal(verifyNostrEvent(tamperedSig), false);
  signer.destroy();
});

test('PBKDF2 + AES-GCM encrypted key vault roundtrips and rejects wrong password', async () => {
  const kp = generateKeyPair();
  const vault = await encryptPrivateKeyVault(kp.privHex, 'secret-pin-42', kp.pubHex);
  assert.equal(vault.pubHex, kp.pubHex);
  assert.equal(vault.npub, kp.npub);

  const recovered = await decryptPrivateKeyVault(vault, 'secret-pin-42');
  assert.equal(recovered, kp.privHex);

  await assert.rejects(() => decryptPrivateKeyVault(vault, 'wrong-pin'));
});

test('SpamFilter accurately detects scam spam, base64 blobs, code, and normal notes', () => {
  assert.equal(
    shouldHideSpam({ content: 'GM Nostr! Testing Handshake TLD resolution today.' }),
    false
  );
  assert.ok(
    scoreSpam({
      content: 'FREE CRYPTO AIRDROP!! Click here to claim 1000x gem https://a.co https://b.co https://c.co',
    }) >= 5
  );
  assert.equal(
    looksLikeEncodedBlob(
      'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5QUJDREVGR0hJSktM\n'.repeat(4)
    ),
    true
  );
  assert.equal(
    looksLikeCode('```ts\nfunction test() {\n  return 42;\n}\n```'),
    true
  );

  const customCfg = {
    ...DEFAULT_EXPLORE_FILTER,
    keywords: ['giveaway'],
    hideCode: true,
  };
  assert.equal(
    shouldHideWithExploreConfig({ content: 'Check out our giveaway!' }, 'Check out our giveaway!', customCfg),
    true
  );
});

test('parseNip65Relays parses read/write flags accurately', async () => {
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);
  const ev = await signer.signEvent({
    kind: 10002,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['r', 'wss://relay.primal.net'],
      ['r', 'wss://purplepag.es', 'read'],
      ['r', 'wss://nos.lol', 'write'],
      ['r', 'https://invalid.example.com'],
    ],
    content: '',
  });
  const parsed = parseNip65Relays(ev);
  assert.deepEqual(parsed, [
    { url: 'wss://relay.primal.net', read: true, write: true },
    { url: 'wss://purplepag.es', read: true, write: false },
    { url: 'wss://nos.lol', read: false, write: true },
  ]);
  signer.destroy();
});

test('PBKDF2-SHA256 Primary & Duress PIN hashing validates matching PINs and rejects mismatches', async () => {
  const primary = await hashPinWithSalt('1234');
  const duress = await hashPinWithSalt('9999');

  assert.equal(primary.iterations >= 210000, true);
  assert.notEqual(primary.salt, duress.salt);
  assert.equal(await verifyPinHash('1234', primary), true);
  assert.equal(await verifyPinHash('9999', primary), false);
  assert.equal(await verifyPinHash('9999', duress), true);
  assert.equal(await verifyPinHash('1234', duress), false);
  assert.equal(await verifyPinHash('', primary), false);
  await assert.rejects(() => hashPinWithSalt('12'));
});

test('matchesWatchKeywords & notification domain/NIP-05/quote detection work accurately', () => {
  assert.equal(matchesWatchKeywords('Deploying HNS DNSSEC relay today', ['dnssec']), true);
  assert.equal(matchesWatchKeywords('Good morning Nostr', ['dnssec', 'bitcoin']), false);
  assert.equal(matchesWatchKeywords('Anything goes', []), true);

  const me = generateKeyPair();
  const friend = generateKeyPair();
  const posts = [
    {
      id: 'note-domain',
      pubkey: friend.pubHex,
      created_at: 100,
      kind: 1,
      tags: [],
      content: 'Shoutout to alice.hns for hosting a great relay!',
      sig: '0'.repeat(128),
    },
    {
      id: 'note-nip05',
      pubkey: friend.pubHex,
      created_at: 200,
      kind: 1,
      tags: [],
      content: 'Check nostr@dso.profile on Cosa Nostr',
      sig: '0'.repeat(128),
    },
    {
      id: 'note-self',
      pubkey: me.pubHex,
      created_at: 300,
      kind: 1,
      tags: [],
      content: 'My own domain is alice.hns',
      sig: '0'.repeat(128),
    },
    {
      id: 'note-unrelated',
      pubkey: friend.pubHex,
      created_at: 400,
      kind: 1,
      tags: [],
      content: 'Mentioning myalice.hns.org should not false-match',
      sig: '0'.repeat(128),
    },
  ];

  const mentions = findIdentityMentionsInPosts(posts, {
    myPubHex: me.pubHex,
    domains: ['alice.hns'],
    nip05s: ['nostr@dso.profile'],
  });
  assert.deepEqual(
    mentions.map((m) => m.event.id).sort(),
    ['note-domain', 'note-nip05']
  );

  const quoteViaTag = {
    id: 'q1',
    pubkey: friend.pubHex,
    created_at: 500,
    kind: 1,
    tags: [['q', 'my-note-id']],
    content: 'Great point!',
    sig: '0'.repeat(128),
  };
  assert.equal(
    isQuoteNotificationEvent(quoteViaTag, me.pubHex, new Set(['my-note-id'])),
    true
  );
});

test('formatLightningAddressShort caps profile lightning addresses at 13 chars plus ellipsis', () => {
  assert.equal(formatLightningAddressShort('satoshi@ln.me'), 'satoshi@ln.me');
  assert.equal(
    formatLightningAddressShort('verylonglightningname@walletofsatoshi.com'),
    'verylonglight...'
  );
  assert.equal(formatLightningAddressShort('  alice@getalby.com  '), 'alice@getalby...');
});

test('parseBunkerTarget supports hex, uppercase hex, npub1, special secrets, and multiple relays', async () => {
  const kp = generateKeyPair();
  const parsedHex = await parseBunkerTarget(
    `bunker://${kp.pubHex.toUpperCase()}?relay=wss%3A%2F%2Frelay.nsec.app&relay=wss://nos.lol&secret=sec-123_ABC%3D`
  );
  assert.equal(parsedHex.remotePubkeyHex, kp.pubHex);
  assert.deepEqual(parsedHex.relays, ['wss://relay.nsec.app', 'wss://nos.lol']);
  assert.equal(parsedHex.secret, 'sec-123_ABC=');

  const parsedNpub = await parseBunkerTarget(`bunker://${kp.npub}?relay=wss://relay.damus.io`);
  assert.equal(parsedNpub.remotePubkeyHex, kp.pubHex);
  assert.deepEqual(parsedNpub.relays, ['wss://relay.damus.io']);
  assert.equal(parsedNpub.secret, undefined);

  const noRelays = await parseBunkerTarget(`bunker://${kp.pubHex}`);
  assert.deepEqual(noRelays.relays, DEFAULT_NIP46_RELAYS);

  await assert.rejects(() => parseBunkerTarget('bunker://not-a-valid-key?relay=wss://nos.lol'));
});

test('buildNostrConnectUri builds valid nostrconnect:// URIs for Amber scanning and copy', () => {
  const kp = generateKeyPair();
  const uri = buildNostrConnectUri({
    clientPubkey: kp.pubHex,
    relays: ['wss://relay.nsec.app', 'wss://nos.lol'],
    secret: 'abcdef123456',
    name: 'Cosa Nostr',
    perms: ['get_public_key', 'sign_event'],
  });
  assert.equal(uri.startsWith(`nostrconnect://${kp.pubHex}?`), true);
  const parsedUrl = new URL(uri.replace(/^nostrconnect:\/\//, 'https://'));
  assert.deepEqual(parsedUrl.searchParams.getAll('relay'), [
    'wss://relay.nsec.app',
    'wss://nos.lol',
  ]);
  assert.equal(parsedUrl.searchParams.get('secret'), 'abcdef123456');
  assert.equal(parsedUrl.searchParams.get('name'), 'Cosa Nostr');
  assert.equal(parsedUrl.searchParams.get('perms'), 'get_public_key,sign_event');
});

test('sanitizeNumericPin and isValidNumericPin enforce digits-only numeric PINs', () => {
  assert.equal(sanitizeNumericPin('12a3b-4!'), '1234');
  assert.equal(sanitizeNumericPin('abcd'), '');
  assert.equal(isValidNumericPin('1234', 4), true);
  assert.equal(isValidNumericPin('123', 4), false);
  assert.equal(isValidNumericPin('12ab', 4), false);
});

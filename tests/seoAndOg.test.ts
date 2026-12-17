import assert from 'node:assert/strict';
import test from 'node:test';
import { nip19 } from 'nostr-tools';
import {
  buildApexSearchUrl,
  buildApexTabUrl,
  buildBootstrapIdentityFromSsr,
  buildShareableProfileUrl,
  extractRouteTarget,
  getApexOriginFromLocation,
  isSubdomainCosanostrHost,
} from '../src/lib/identity/resolver.ts';
import { splitNoteContent } from '../src/components/NoteCard.tsx';
import { extractOgMetaFromHtml, fetchLinkPreviewServer } from '../server/linkPreview.ts';
import { formatFollowDisplay } from '../src/components/FollowingView.tsx';
import {
  isReplyNote,
  resolveFollowParams,
} from '../src/components/ProfileView.tsx';
import {
  buildQrPrimaryOptions,
  formatQrProfileDomain,
} from '../src/components/Modals.tsx';
import {
  buildPassportOgImagePath,
  DEFAULT_SEO_SETTINGS,
  normalizeCanonicalOrigin,
} from '../src/lib/seo.ts';
import {
  renderDefaultOgPng,
  renderPassportOgPng,
} from '../server/ogPassport.ts';
import {
  injectSeoAndOgHtml,
  isAssetOrInternalPath,
  resolveEntryDescriptor,
} from '../server/seoOg.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('extractRouteTarget handles sld.html, tld.html, metaTarget, subdomain, and paths', () => {
  assert.deepEqual(
    extractRouteTarget({
      hostname: 'hnstld.cosanostr',
      pathname: '/',
      search: '',
      hash: '',
    }),
    { identifier: 'hnstld' }
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/sld.html',
      search: '?domain=domain.com',
      hash: '',
    }),
    { identifier: 'domain.com' }
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/tld.html',
      search: '',
      hash: '',
      metaTarget: 'nind',
    }),
    { identifier: 'nind' }
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/sld.html',
      search: '',
      hash: '',
    }),
    {}
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/vitalik.eth',
      search: '',
      hash: '',
    }),
    { identifier: 'vitalik.eth' }
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/explore',
      search: '',
      hash: '',
    }),
    { view: 'explore' }
  );

  assert.deepEqual(
    extractRouteTarget({
      hostname: 'cosanostr',
      pathname: '/explore',
      search: '?tag=Bitcoin',
      hash: '',
    }),
    { view: 'explore', tag: 'bitcoin' }
  );
});

test('subdomain search and tab navigation redirect cleanly back to apex cosanostr', () => {
  assert.equal(isSubdomainCosanostrHost('hnstld.cosanostr'), true);
  assert.equal(isSubdomainCosanostrHost('cosanostr'), false);
  assert.equal(isSubdomainCosanostrHost('localhost:6666'), false);

  assert.equal(
    getApexOriginFromLocation({ protocol: 'https:', port: '' }),
    'https://cosanostr'
  );
  assert.equal(
    buildApexSearchUrl('domain.com', 'https://cosanostr'),
    'https://cosanostr/domain.com'
  );
  assert.equal(
    buildApexSearchUrl('#handshake', 'https://cosanostr'),
    'https://cosanostr/explore?tag=handshake'
  );
  assert.equal(
    buildApexTabUrl('home', 'https://cosanostr'),
    'https://cosanostr/'
  );
  assert.equal(
    buildApexTabUrl('following', 'https://cosanostr'),
    'https://cosanostr/following'
  );
});

test('buildShareableProfileUrl formats HNS TLDs as subdomains and SLDs/ENS as paths', () => {
  assert.equal(
    buildShareableProfileUrl(
      { kind: 'hns_tld', domain: 'hnstld', ensName: null, nip05: null, npub: null },
      'https://cosanostr'
    ),
    'https://hnstld.cosanostr'
  );

  assert.equal(
    buildShareableProfileUrl(
      { kind: 'icann', domain: 'domain.com', ensName: null, nip05: null, npub: null },
      'https://cosanostr/'
    ),
    'https://cosanostr/domain.com'
  );

  assert.equal(
    buildShareableProfileUrl(
      { kind: 'ens', domain: 'vitalik.eth', ensName: 'vitalik.eth', nip05: null, npub: null },
      'https://nind.cosanostr'
    ),
    'https://cosanostr/vitalik.eth'
  );
});

test('formatFollowDisplay and resolveFollowParams preserve domain vs npub follow intent', () => {
  const sampleNpub = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj';

  // Following from hnstld.cosanostr saves and renders 'hnstld'
  const hnsParams = resolveFollowParams(
    { kind: 'hns_tld', domain: 'hnstld', ensName: null, nip05: null },
    { domain: 'other.com', nip05: 'a@b.com' }
  );
  assert.deepEqual(hnsParams, { domain: 'hnstld', nip05: 'a@b.com' });

  const hnsDisplay = formatFollowDisplay({
    npub: sampleNpub,
    domain: hnsParams.domain,
    nip05: hnsParams.nip05,
    type: 'domain',
  });
  assert.equal(hnsDisplay.name, 'hnstld');
  assert.equal(hnsDisplay.handle, '@hnstld');

  // Following from npub saves only npub (does not attach cached domain)
  const npubParams = resolveFollowParams(
    { kind: 'npub', domain: 'hnstld', ensName: null, nip05: 'a@b.com' },
    { domain: 'hnstld', nip05: 'a@b.com' }
  );
  assert.deepEqual(npubParams, { domain: null, nip05: null });

  const npubDisplay = formatFollowDisplay({
    npub: sampleNpub,
    domain: npubParams.domain,
    nip05: npubParams.nip05,
    type: 'npub',
  });
  assert.match(npubDisplay.name, /^npub1/);
  assert.match(npubDisplay.handle, /^@npub1/);
});

test('isReplyNote keeps standalone notes citing another event via mention under Notes', () => {
  assert.equal(isReplyNote({ tags: [] }), false);
  assert.equal(isReplyNote({ tags: [['e', 'abcd', '', 'mention']] }), false);
  assert.equal(isReplyNote({ tags: [['e', 'abcd', '', 'reply']] }), true);
  assert.equal(isReplyNote({ tags: [['e', 'abcd', '', 'root']] }), true);
  assert.equal(isReplyNote({ tags: [['e', 'abcd']] }), true);
});

test('resolveEntryDescriptor routes sld.html, tld.html, and index.html accurately', () => {
  assert.deepEqual(
    resolveEntryDescriptor({ hostname: 'hnstld.cosanostr', pathname: '/' }),
    { template: 'tld', routeMode: 'tld', identifier: 'hnstld' }
  );

  assert.deepEqual(
    resolveEntryDescriptor({ hostname: 'cosanostr', pathname: '/domain.com' }),
    { template: 'sld', routeMode: 'sld', identifier: 'domain.com' }
  );

  assert.deepEqual(
    resolveEntryDescriptor({ hostname: 'cosanostr', pathname: '/vitalik.eth' }),
    { template: 'sld', routeMode: 'sld', identifier: 'vitalik.eth' }
  );

  assert.deepEqual(
    resolveEntryDescriptor({
      hostname: 'cosanostr',
      pathname: '/sld.html',
      queryDomain: 'example.org',
    }),
    { template: 'sld', routeMode: 'sld', identifier: 'example.org' }
  );

  assert.deepEqual(
    resolveEntryDescriptor({ hostname: 'cosanostr', pathname: '/explore' }),
    { template: 'index', routeMode: 'home', identifier: null }
  );

  assert.equal(isAssetOrInternalPath('/domain.com'), false);
  assert.equal(isAssetOrInternalPath('/vitalik.eth'), false);
  assert.equal(isAssetOrInternalPath('/sld.html'), false);
  assert.equal(isAssetOrInternalPath('/api/og/passport.png'), true);
  assert.equal(isAssetOrInternalPath('/assets/index-123.js'), true);
});

test('injectSeoAndOgHtml injects dynamic OG Passport metadata and escapes untrusted chars', () => {
  const baseHtml = `<!doctype html><html><head>
    <meta name="cosanostr:route-mode" content="tld" />
    <meta name="cosanostr:route-target" content="" />
    <title>Default</title>
    <meta name="description" content="Default" />
    <link rel="canonical" href="https://cosanostr/" />
    <meta property="og:title" content="Default" />
    <meta property="og:description" content="Default" />
    <meta property="og:url" content="https://cosanostr/" />
    <meta property="og:image" content="https://cosanostr/api/og/default.png" />
    <meta name="twitter:image" content="https://cosanostr/api/og/default.png" />
  </head><body></body></html>`;

  const rendered = injectSeoAndOgHtml(baseHtml, {
    origin: 'https://cosanostr',
    descriptor: { template: 'tld', routeMode: 'tld', identifier: 'hnstld' },
    npub: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
  });

  assert.match(rendered, /<meta name="cosanostr:route-target" content="hnstld" \/>/);
  assert.match(
    rendered,
    /property="og:image" content="https:\/\/cosanostr\/api\/og\/passport\.png\?id=hnstld&amp;type=tld/
  );
  assert.match(rendered, /href="https:\/\/hnstld\.cosanostr\/"/);
});

test('renderPassportOgPng and renderDefaultOgPng generate valid PNG images safely', () => {
  const defaultPng = renderDefaultOgPng({
    title: 'Cosa Nostr — Handshake, DNS & ENS',
    canonicalOrigin: 'https://cosanostr',
  });
  assert.equal(defaultPng.subarray(0, 8).equals(PNG_MAGIC), true);
  assert.ok(defaultPng.byteLength > 5000);

  const tldPng = renderPassportOgPng({
    identifier: 'hnstld',
    mode: 'tld',
    npub: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    verified: true,
  });
  assert.equal(tldPng.subarray(0, 8).equals(PNG_MAGIC), true);
  assert.ok(tldPng.byteLength > 5000);

  const sldPng = renderPassportOgPng({
    identifier: 'domain.com',
    mode: 'sld',
  });
  assert.equal(sldPng.subarray(0, 8).equals(PNG_MAGIC), true);
  assert.ok(sldPng.byteLength > 5000);

  // XML special chars must not crash SVG rendering
  const escapedPng = renderPassportOgPng({
    identifier: 'test<script>&"1',
    mode: 'sld',
  });
  assert.equal(escapedPng.subarray(0, 8).equals(PNG_MAGIC), true);
});

test('SEO helpers normalize origin and build passport OG image URLs', () => {
  assert.equal(normalizeCanonicalOrigin('cosanostr/'), 'https://cosanostr');
  assert.equal(DEFAULT_SEO_SETTINGS.canonicalOrigin, 'https://cosanostr');
  assert.equal(
    buildPassportOgImagePath({ identifier: 'domain.com', mode: 'sld' }),
    '/api/og/passport.png?id=domain.com&type=sld'
  );
});

test('QrShareModal builds Profile (without https://), Web, Npub, and optional NIP-05 toggles', () => {
  assert.equal(formatQrProfileDomain('https://hnstld.cosanostr/'), 'hnstld');
  assert.equal(formatQrProfileDomain('https://domain.com/'), 'domain.com');
  assert.equal(formatQrProfileDomain('hnstld'), 'hnstld');

  const withDomain = buildQrPrimaryOptions({
    domain: 'hnstld',
    ensName: null,
    nip05: 'alice@hnstld',
    npub: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    shareUrl: 'https://hnstld.cosanostr',
  });
  assert.deepEqual(withDomain, [
    { id: 'profile', label: 'Profile', value: 'hnstld' },
    { id: 'web', label: 'Web', value: 'https://hnstld.cosanostr' },
    {
      id: 'npub',
      label: 'Npub',
      value: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    },
    { id: 'nip05', label: 'NIP-05', value: 'alice@hnstld' },
  ]);

  const npubOnly = buildQrPrimaryOptions({
    domain: null,
    ensName: null,
    nip05: null,
    npub: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    shareUrl: 'https://cosanostr/npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
  });
  assert.deepEqual(npubOnly, [
    {
      id: 'web',
      label: 'Web',
      value: 'https://cosanostr/npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    },
    {
      id: 'npub',
      label: 'Npub',
      value: 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5z0qfj',
    },
  ]);
});

test('injectSeoAndOgHtml embeds SSR TXT/npub bootstrap tags and buildBootstrapIdentityFromSsr hydrates synchronously', () => {
  const sampleNpub = nip19.npubEncode('11'.repeat(32));
  const baseHtml = `<!doctype html><html><head><title>Default</title></head><body></body></html>`;
  const rendered = injectSeoAndOgHtml(baseHtml, {
    origin: 'https://cosanostr',
    descriptor: { template: 'tld', routeMode: 'tld', identifier: 'hnstld' },
    npub: sampleNpub,
    txtRecords: [`nostr:${sampleNpub}`, 'ln:alice@getalby.com', 'x:alice'],
  });

  assert.match(rendered, /<meta name="cosanostr:route-npub" content="npub1[a-z0-9]+"/);
  assert.match(rendered, /<meta name="cosanostr:route-txt" content=/);

  const hydrated = buildBootstrapIdentityFromSsr({
    identifier: 'hnstld',
    npub: sampleNpub,
    txtRecords: [`nostr:${sampleNpub}`, 'ln:alice@getalby.com', 'x:alice'],
  });
  assert.ok(hydrated);
  assert.equal(hydrated.kind, 'hns_tld');
  assert.equal(hydrated.domain, 'hnstld');
  assert.equal(hydrated.npub, sampleNpub);
  assert.equal(hydrated.verificationStatus, 'verified_dns_txt');
  assert.equal(hydrated.txtFields.ln, 'alice@getalby.com');
  assert.equal(hydrated.txtFields.socials[0]?.key, 'x');
});

test('splitNoteContent extracts embeddable OG preview links while excluding images, videos, and YouTube', () => {
  const note =
    'Check out https://hnstld.cosanostr and https://example.com/post.html plus https://img.example.com/pic.png and https://youtu.be/dQw4w9WgXcQ';
  const parts = splitNoteContent(note);
  assert.deepEqual(parts.images, ['https://img.example.com/pic.png']);
  assert.equal(parts.youtube, 'dQw4w9WgXcQ');
  assert.deepEqual(parts.links, ['https://hnstld.cosanostr/', 'https://example.com/post.html']);
});

test('extractOgMetaFromHtml and fetchLinkPreviewServer resolve Cosa Nostr passports and reject unsafe schemes', async () => {
  const html = `<!doctype html><html><head>
    <title>Fallback Title</title>
    <meta content="Nostr Article &amp; Notes" property="og:title" />
    <meta property="og:description" content="Decentralized &#39;social&#39; identity" />
    <meta property="og:image" content="/assets/preview.png" />
    <meta property="og:site_name" content="ExampleSite" />
  </head><body></body></html>`;
  const parsed = extractOgMetaFromHtml(html, 'https://example.com/article');
  assert.equal(parsed.title, 'Nostr Article & Notes');
  assert.equal(parsed.description, "Decentralized 'social' identity");
  assert.equal(parsed.image, 'https://example.com/assets/preview.png');
  assert.equal(parsed.siteName, 'ExampleSite');

  const xssMeta = extractOgMetaFromHtml(
    `<meta property="og:image" content="javascript:alert(1)" />`,
    'https://example.com'
  );
  assert.equal(xssMeta.image, null);

  const validNpub = nip19.npubEncode('22'.repeat(32));
  const cosanostrPreview = await fetchLinkPreviewServer(`https://${validNpub}.cosanostr`);
  assert.equal(cosanostrPreview.isCosanostrProfile, true);
  assert.equal(cosanostrPreview.title, validNpub);
  assert.equal(cosanostrPreview.description, validNpub);
  assert.doesNotMatch(cosanostrPreview.title, /Handshake TLD Nostr Passport/i);
  assert.match(cosanostrPreview.image || '', /^\/api\/og\/passport\.png\?/);
});


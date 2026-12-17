import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  consumeSsoCode,
  createOrUpdateServerSession,
  deleteServerSession,
  isTrustedAuthOrigin,
  mintSsoCodeForSession,
  readServerSession,
  registerAuthSessionRoutes,
  resetAuthSessionStoresForTest,
  sanitizeAuthSessionInput,
  validateSsoNextUrl,
} from '../server/authSession.ts';
import { ActiveSigner, generateKeyPair } from '../src/lib/nostr/crypto.ts';

test('isTrustedAuthOrigin and validateSsoNextUrl allow cosanostr/subdomains and reject evil origins', () => {
  assert.equal(isTrustedAuthOrigin('https://cosanostr', 'cosanostr'), true);
  assert.equal(isTrustedAuthOrigin('https://hnstld.cosanostr', 'cosanostr'), true);
  assert.equal(isTrustedAuthOrigin('https://sub.domain.cosanostr', 'cosanostr'), true);
  assert.equal(isTrustedAuthOrigin('http://localhost:3000', 'localhost:3000'), true);

  assert.equal(isTrustedAuthOrigin('http://cosanostr', 'cosanostr'), false);
  assert.equal(isTrustedAuthOrigin('https://evil.com', 'cosanostr'), false);
  assert.equal(isTrustedAuthOrigin('https://cosanostr.evil.com', 'cosanostr'), false);
  assert.equal(isTrustedAuthOrigin('javascript:alert(1)', 'cosanostr'), false);

  const safeNext = validateSsoNextUrl(
    'https://hnstld.cosanostr/?sso_code=stale&foo=1',
    'cosanostr'
  );
  assert.ok(safeNext);
  assert.equal(safeNext.toString(), 'https://hnstld.cosanostr/?foo=1');
  assert.equal(validateSsoNextUrl('https://evil.com/phish', 'cosanostr'), null);
});

test('sanitizeAuthSessionInput verifies keypair ownership and NIP-46 structure', () => {
  const kp1 = generateKeyPair();
  const kp2 = generateKeyPair();

  const validLocal = sanitizeAuthSessionInput({
    method: 'local',
    pubHex: kp1.pubHex,
    privHex: kp1.privHex,
  });
  assert.ok(validLocal);
  assert.equal(validLocal.pubHex, kp1.pubHex.toLowerCase());

  // Mismatched privHex/pubHex must be rejected
  assert.equal(
    sanitizeAuthSessionInput({
      method: 'local',
      pubHex: kp1.pubHex,
      privHex: kp2.privHex,
    }),
    null
  );

  const validNip07 = sanitizeAuthSessionInput({
    method: 'nip07',
    pubHex: kp1.pubHex,
  });
  assert.ok(validNip07);

  const restoredNip07 = ActiveSigner.fromRestoredNip07(kp1.pubHex);
  assert.equal(restoredNip07.method, 'nip07');
  assert.equal(restoredNip07.pubHex, kp1.pubHex.toLowerCase());

  assert.equal(
    sanitizeAuthSessionInput({
      method: 'nip46',
      pubHex: kp1.pubHex,
      nip46: {
        clientSecretHex: 'not-hex',
        remotePubHex: kp2.pubHex,
        relays: ['wss://nos.lol'],
      },
    }),
    null
  );
});

test('SSO code exchange is single-use and logout clears the entire session family', () => {
  resetAuthSessionStoresForTest();
  const kp = generateKeyPair();

  const apexSid = createOrUpdateServerSession({
    method: 'local',
    pubHex: kp.pubHex,
    privHex: kp.privHex,
  });
  assert.equal(readServerSession(apexSid)?.pubHex, kp.pubHex);

  const code = mintSsoCodeForSession(apexSid);
  assert.ok(code);

  const consumed = consumeSsoCode(code);
  assert.ok(consumed);
  assert.equal(consumed.session.pubHex, kp.pubHex);
  assert.notEqual(consumed.newSid, apexSid);

  // Single-use guarantee: reusing code fails
  assert.equal(consumeSsoCode(code), null);
  assert.equal(readServerSession(consumed.newSid)?.pubHex, kp.pubHex);

  // Logout on apex revokes both apexSid and subdomain newSid
  deleteServerSession(apexSid);
  assert.equal(readServerSession(apexSid), null);
  assert.equal(readServerSession(consumed.newSid), null);
});

test('HTTP auth routes enforce CSRF/CORS and carry session from apex to subdomain', async () => {
  resetAuthSessionStoresForTest();
  const app = express();
  app.use(express.json());
  registerAuthSessionRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const kp = generateKeyPair();

    // Reject untrusted CORS origin
    const evilRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'GET',
      headers: {
        Origin: 'https://evil.com',
        'X-Requested-With': 'CosaNostr',
      },
    });
    assert.equal(evilRes.status, 403);

    // Reject missing CSRF header
    const noCsrfRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: {
        Origin: 'https://cosanostr',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ method: 'nip07', pubHex: kp.pubHex }),
    });
    assert.equal(noCsrfRes.status, 403);

    // Sign in on apex
    const loginRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: {
        Origin: 'https://cosanostr',
        'Content-Type': 'application/json',
        'X-Requested-With': 'CosaNostr',
      },
      body: JSON.stringify({
        method: 'local',
        pubHex: kp.pubHex,
        privHex: kp.privHex,
      }),
    });
    assert.equal(loginRes.status, 200);
    const setCookies = loginRes.headers.getSetCookie();
    const sidCookie = setCookies.find((c) => c.startsWith('cosanostr_sid='));
    assert.ok(sidCookie);
    const sidPair = sidCookie.split(';')[0];

    // Subdomain requests one-time SSO code from apex with strict CORS reflection
    const codeRes = await fetch(`${baseUrl}/api/auth/sso-code`, {
      method: 'GET',
      headers: {
        Origin: 'https://hnstld.cosanostr',
        'X-Requested-With': 'CosaNostr',
        Cookie: sidPair,
      },
    });
    assert.equal(codeRes.status, 200);
    assert.equal(codeRes.headers.get('access-control-allow-origin'), 'https://hnstld.cosanostr');
    assert.equal(codeRes.headers.get('access-control-allow-credentials'), 'true');
    const codeJson = (await codeRes.json()) as { authenticated: boolean; code: string };
    assert.equal(codeJson.authenticated, true);
    assert.ok(codeJson.code);

    // Subdomain exchanges SSO code on its own origin
    const exchRes = await fetch(`${baseUrl}/api/auth/sso-exchange`, {
      method: 'POST',
      headers: {
        Origin: 'https://hnstld.cosanostr',
        'Content-Type': 'application/json',
        'X-Requested-With': 'CosaNostr',
      },
      body: JSON.stringify({ code: codeJson.code }),
    });
    assert.equal(exchRes.status, 200);
    const exchJson = (await exchRes.json()) as {
      authenticated: boolean;
      session: { pubHex: string; privHex?: string };
    };
    assert.equal(exchJson.authenticated, true);
    assert.equal(exchJson.session.pubHex, kp.pubHex);
    assert.equal(exchJson.session.privHex, kp.privHex);

    const subSidPair = exchRes.headers
      .getSetCookie()
      .find((c) => c.startsWith('cosanostr_sid='))
      ?.split(';')[0];
    assert.ok(subSidPair);

    // Top-level sso-bounce rejects external redirect targets
    const badBounce = await fetch(
      `${baseUrl}/api/auth/sso-bounce?next=${encodeURIComponent('https://evil.com')}`,
      { redirect: 'manual' }
    );
    assert.equal(badBounce.status, 400);

    // Logout on apex revokes subdomain cookie as well
    await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: 'https://cosanostr',
        'X-Requested-With': 'CosaNostr',
        Cookie: sidPair,
      },
    });

    const afterLogoutSub = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'GET',
      headers: {
        Origin: 'https://hnstld.cosanostr',
        'X-Requested-With': 'CosaNostr',
        Cookie: subSidPair,
      },
    });
    const afterJson = (await afterLogoutSub.json()) as { authenticated: boolean };
    assert.equal(afterJson.authenticated, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

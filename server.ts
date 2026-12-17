import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { verifyCertificateWithTlsa } from './server/dnsLite.ts';
import {
  checkLnurlPayServer,
  DEFAULT_DNS_SERVERS,
  fetchExternalJsonServer,
  fetchLnurlInvoiceServer,
  resolveDnsTxtServer,
  resolveEnsServer,
  resolveNip05Server,
  resolveRelayServer,
} from './server/dnsNip05.ts';
import { registerAuthSessionRoutes } from './server/authSession.ts';
import { fetchLinkPreviewServer } from './server/linkPreview.ts';
import { fetchAuthorNotesServer } from './server/nostrNotes.ts';
import {
  renderDefaultOgPng,
  renderPassportOgPng,
  type PassportOgOptions,
} from './server/ogPassport.ts';
import {
  injectSeoAndOgHtml,
  isAssetOrInternalPath,
  quickLookupProfileForOg,
  resolveEntryDescriptor,
  sanitizeOgIdentifier,
} from './server/seoOg.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IS_PROD = process.env.NODE_ENV === 'production';

function resolveListenPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;
  if (!IS_PROD && nginxPort && envPort === nginxPort) {
    return defaultAppPort;
  }
  return (Number.isInteger(envPort) && envPort > 0 ? envPort : defaultAppPort);
}

const PORT = resolveListenPort();

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  // Basic security headers for API responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Cross-subdomain session & SSO routes
  registerAuthSessionRoutes(app);

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'cosanostr', runtime: 'node-express' });
  });

  // NIP-05 custom HNS/DNS/ENS lookup with optional DNSSEC + DANE/TLSA
  app.post('/api/nip05/resolve', async (req, res) => {
    try {
      const result = await resolveNip05Server(req.body);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        valid: false,
        error: e instanceof Error ? e.message : 'NIP-05 resolution failed',
      });
    }
  });

  // Direct HNS / DNS / ENS IP TXT record resolution (DNSSEC not required for TXT by default)
  app.post('/api/dns/txt', async (req, res) => {
    try {
      const domain = String(req.body?.domain || '');
      const dnsServers = Array.isArray(req.body?.dnsServers)
        ? req.body.dnsServers.filter((x: unknown): x is string => typeof x === 'string')
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const doh = typeof req.body?.doh === 'string' ? req.body.doh : undefined;
      const fallbackDoh = Boolean(req.body?.fallbackDoh);
      const dnssec = Boolean(req.body?.dnssec);
      const noCache = Boolean(req.body?.noCache);
      const result = await resolveDnsTxtServer(domain, dnsServers, {
        dohTemplate: doh,
        fallbackDoh,
        dnssec,
        noCache,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        error: e instanceof Error ? e.message : 'DNS TXT resolution failed',
      });
    }
  });

  app.get('/api/dns/txt', async (req, res) => {
    try {
      const domain = String(req.query.domain || '');
      const dnsParam = typeof req.query.dns === 'string' ? req.query.dns : '';
      const dnsServers = dnsParam
        ? dnsParam.split(',').map((s) => s.trim()).filter(Boolean)
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const result = await resolveDnsTxtServer(domain, dnsServers, {
        fallbackDoh: req.query.fallbackDoh === '1',
        dnssec: req.query.dnssec === '1',
        noCache: req.query.noCache === '1',
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        error: e instanceof Error ? e.message : 'DNS TXT resolution failed',
      });
    }
  });

  // Relay resolution & letsdane-style DNSSEC / DANE verification endpoint
  app.post('/api/relay/resolve', async (req, res) => {
    try {
      const url = String(req.body?.url || '');
      const dnsServers = Array.isArray(req.body?.dnsServers)
        ? req.body.dnsServers.filter((x: unknown): x is string => typeof x === 'string')
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const dnssec = Boolean(req.body?.dnssec);
      const allowLocal = Boolean(req.body?.allowLocal);
      const resolved = await resolveRelayServer({ url, dnsServers, dnssec, allowLocal });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        valid: resolved.valid,
        url: resolved.url,
        host: resolved.host,
        port: resolved.port,
        addresses: resolved.addresses,
        dnsServer: resolved.dnsServer,
        dnssecStatus: resolved.dnssecStatus,
        tlsaRecords: resolved.tlsaRecords,
        error: resolved.error,
      });
    } catch (e) {
      res.status(400).json({
        valid: false,
        error: e instanceof Error ? e.message : 'Relay resolution failed',
      });
    }
  });

  // NIP-11 relay information document lookup (bypasses browser CORS & uses configured DNS)
  app.post('/api/relay/nip11', async (req, res) => {
    try {
      const rawUrl = String(req.body?.url || '').trim();
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
        throw new Error('Relay URL must start with wss:// or ws://');
      }
      const httpUrl = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}${parsed.pathname || '/'}`;
      const dnsServers = Array.isArray(req.body?.dnsServers)
        ? req.body.dnsServers.filter((x: unknown): x is string => typeof x === 'string')
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const allowLocal = Boolean(req.body?.allowLocal);
      const nip11 = await fetchExternalJsonServer({
        url: httpUrl,
        dnsServers,
        allowLocal,
        maxBytes: 131072,
        tryHttpFallback: parsed.protocol === 'ws:',
        accept: 'application/nostr+json, application/json',
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, nip11 });
    } catch (e) {
      res.status(400).json({
        ok: false,
        error: e instanceof Error ? e.message : 'NIP-11 fetch failed',
      });
    }
  });

  // Ethereum Name Service (.eth) resolution via ENS Registry + HNS/DNS/ENS TXT bridge
  app.get('/api/ens/resolve', async (req, res) => {
    try {
      const name = String(req.query.name || '');
      const dnsParam = typeof req.query.dns === 'string' ? req.query.dns : '';
      const dnsServers = dnsParam
        ? dnsParam.split(',').map((s) => s.trim()).filter(Boolean)
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const result = await resolveEnsServer(name, dnsServers);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        error: e instanceof Error ? e.message : 'ENS resolution failed',
      });
    }
  });

  // External Apps Store catalog proxy (e.g. https://hns.onl/nostr.json)
  app.get('/api/apps/catalog', async (req, res) => {
    try {
      const url = String(req.query.url || 'https://hns.onl/nostr.json');
      const dnsParam = typeof req.query.dns === 'string' ? req.query.dns : '';
      const dnsServers = dnsParam
        ? dnsParam.split(',').map((s) => s.trim()).filter(Boolean)
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const allowLocal = req.query.allowLocal === '1';
      const data = await fetchExternalJsonServer({
        url,
        dnsServers,
        allowLocal,
        maxBytes: 524288,
        tryHttpFallback: true,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (e) {
      res.status(502).json({
        error: e instanceof Error ? e.message : 'Failed to fetch apps catalog',
      });
    }
  });

  // Validate LNURL-pay / Lightning Address endpoint via custom DNS + HTTPS/HTTP
  app.post('/api/lnurl/check', async (req, res) => {
    try {
      const address = String(req.body?.address || '');
      const dnsServers = Array.isArray(req.body?.dnsServers)
        ? req.body.dnsServers.filter((x: unknown): x is string => typeof x === 'string')
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const allowLocal = Boolean(req.body?.allowLocal);
      const result = await checkLnurlPayServer({ address, dnsServers, allowLocal });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        valid: false,
        error: e instanceof Error ? e.message : 'Lightning address check failed',
      });
    }
  });

  // Fetch BOLT11 invoice from LNURL-pay callback (supports NIP-57 zap request)
  app.post('/api/lnurl/invoice', async (req, res) => {
    try {
      const callback = String(req.body?.callback || '');
      const amountMsats = Number(req.body?.amountMsats || 0);
      const nostr = typeof req.body?.nostr === 'string' ? req.body.nostr : undefined;
      const comment = typeof req.body?.comment === 'string' ? req.body.comment : undefined;
      const dnsServers = Array.isArray(req.body?.dnsServers)
        ? req.body.dnsServers.filter((x: unknown): x is string => typeof x === 'string')
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);
      const allowLocal = Boolean(req.body?.allowLocal);
      const result = await fetchLnurlInvoiceServer({
        callback,
        amountMsats,
        nostr,
        comment,
        dnsServers,
        allowLocal,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (e) {
      res.status(400).json({
        error: e instanceof Error ? e.message : 'Failed to fetch Lightning invoice',
      });
    }
  });

  const getRequestHost = (req: express.Request): string => {
    const fwdHost = req.headers['x-forwarded-host'];
    const raw = Array.isArray(fwdHost)
      ? fwdHost[0]
      : fwdHost || req.headers.host || 'cosanostr';
    return String(raw).split(',')[0].trim();
  };

  const getRequestOrigin = (req: express.Request): string => {
    const host = getRequestHost(req);
    const fwdProto = req.headers['x-forwarded-proto'];
    const protoRaw = Array.isArray(fwdProto)
      ? fwdProto[0]
      : fwdProto || req.protocol || 'https';
    const proto = String(protoRaw).split(',')[0].trim().toLowerCase() === 'http' ? 'http' : 'https';
    const envOrigin = (process.env.SEO_CANONICAL_ORIGIN || '').trim().replace(/\/+$/, '');
    if (envOrigin && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
      return envOrigin;
    }
    return `${proto}://${host || 'cosanostr'}`;
  };

  // Default social sharing OpenGraph PNG banner
  const handleDefaultOg = (req: express.Request, res: express.Response) => {
    try {
      const origin = (
        (typeof req.query.origin === 'string' && req.query.origin.trim()) ||
        process.env.SEO_CANONICAL_ORIGIN ||
        getRequestOrigin(req)
      ).slice(0, 120);
      const title =
        typeof req.query.title === 'string' && req.query.title.trim()
          ? req.query.title.trim().slice(0, 60)
          : process.env.SEO_SITE_TITLE || 'COSA NOSTR';
      const description =
        typeof req.query.description === 'string' && req.query.description.trim()
          ? req.query.description.trim().slice(0, 140)
          : process.env.SEO_SITE_DESCRIPTION ||
            'Decentralized Nostr Client · HNS · DNS · ENS';
      const png = renderDefaultOgPng({
        title,
        description,
        canonicalOrigin: origin,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
      res.send(png);
    } catch (e) {
      res.status(500).json({
        error: e instanceof Error ? e.message : 'Failed to generate default OG image',
      });
    }
  };

  app.get('/api/og/default.png', handleDefaultOg);
  app.get('/og-default.png', handleDefaultOg);

  // Dynamic Passport OG sharing PNG image (supports hnstld.cosanostr and cosanostr/domain.com)
  const handlePassportOg = async (req: express.Request, res: express.Response) => {
    try {
      const rawId =
        (typeof req.params.id === 'string' && req.params.id) ||
        (typeof req.query.id === 'string' && req.query.id) ||
        (typeof req.query.domain === 'string' && req.query.domain) ||
        '';
      const cleanId = sanitizeOgIdentifier(rawId.replace(/\.png$/i, '')) || 'cosanostr';
      const rawType = typeof req.query.type === 'string' ? req.query.type.toLowerCase() : 'auto';
      const mode: PassportOgOptions['mode'] =
        rawType === 'tld' ||
        rawType === 'sld' ||
        rawType === 'ens' ||
        rawType === 'nip05' ||
        rawType === 'npub'
          ? rawType
          : 'auto';

      const explicitNpub =
        typeof req.query.npub === 'string' && /^npub1[a-z0-9]{58,}$/i.test(req.query.npub.trim())
          ? req.query.npub.trim().toLowerCase()
          : null;
      const displayName =
        typeof req.query.name === 'string' ? req.query.name.trim().slice(0, 48) : null;

      const resolvedNpub =
        explicitNpub ||
        ((await quickLookupProfileForOg(cleanId, 800).catch(() => null))?.npub ?? null);

      const baseHost = (process.env.SEO_CANONICAL_ORIGIN || 'https://cosanostr')
        .replace(/\/+$/, '')
        .replace(/^https?:\/\//i, '');
      const isTld = mode === 'tld' || (!cleanId.includes('.') && !cleanId.includes('@') && mode === 'auto');
      const canonicalUrl = isTld
        ? `https://${cleanId.replace(/\.cosanostr$/i, '')}.${baseHost}`
        : `https://${baseHost}/${cleanId}`;

      const png = renderPassportOgPng({
        identifier: cleanId,
        mode,
        npub: resolvedNpub,
        displayName,
        canonicalUrl,
        verified: Boolean(resolvedNpub),
      });

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
      res.send(png);
    } catch (e) {
      res.status(500).json({
        error: e instanceof Error ? e.message : 'Failed to generate OG passport image',
      });
    }
  };

  app.get('/api/og/passport.png', (req, res) => void handlePassportOg(req, res));
  app.get('/og/passport/:id.png', (req, res) => void handlePassportOg(req, res));

  // OpenGraph social link preview fetcher for URLs embedded in Nostr notes
  app.get('/api/og/link-preview', async (req, res) => {
    try {
      const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
      if (!targetUrl) {
        res.status(400).json({ error: 'Missing url query parameter' });
        return;
      }
      const preview = await fetchLinkPreviewServer(targetUrl);
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=1800');
      res.json(preview);
    } catch (e) {
      res.status(400).json({
        error: e instanceof Error ? e.message : 'Failed to fetch link preview',
      });
    }
  });

  // Server-assisted verified Kind 1 author notes fallback
  app.get('/api/nostr/author-notes', async (req, res) => {
    try {
      const pubkey = typeof req.query.pubkey === 'string' ? req.query.pubkey.trim() : '';
      const limit = Number(req.query.limit || 40);
      const untilRaw = req.query.until ? Number(req.query.until) : undefined;
      const relaysParam = typeof req.query.relays === 'string' ? req.query.relays : '';
      const extraRelays = relaysParam
        ? relaysParam.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const bypassCache = req.query.refresh === '1';

      const events = await fetchAuthorNotesServer({
        pubhex: pubkey,
        extraRelays,
        limit,
        until: untilRaw,
        bypassCache,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ events });
    } catch (e) {
      res.status(400).json({
        events: [],
        error: e instanceof Error ? e.message : 'Failed to fetch author notes',
      });
    }
  });

  // Robots & Sitemap for search engine crawlers
  app.get('/robots.txt', (req, res) => {
    const origin = (process.env.SEO_CANONICAL_ORIGIN || getRequestOrigin(req)).replace(/\/+$/, '');
    res.type('text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(
      [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/dns/',
        'Disallow: /api/nip05/',
        'Disallow: /api/relay/',
        'Disallow: /api/lnurl/',
        'Disallow: /ws/',
        '',
        `Sitemap: ${origin}/sitemap.xml`,
        '',
      ].join('\n')
    );
  });

  app.get('/sitemap.xml', (req, res) => {
    const origin = (process.env.SEO_CANONICAL_ORIGIN || getRequestOrigin(req)).replace(/\/+$/, '');
    const nowIso = new Date().toISOString().split('T')[0];
    const urls = [
      { loc: `${origin}/`, priority: '1.0', changefreq: 'daily' },
      { loc: `${origin}/explore`, priority: '0.8', changefreq: 'hourly' },
      { loc: `${origin}/apps`, priority: '0.7', changefreq: 'weekly' },
      { loc: `${origin}/sld.html`, priority: '0.7', changefreq: 'weekly' },
      { loc: `${origin}/tld.html`, priority: '0.7', changefreq: 'weekly' },
    ];
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map(
        (u) =>
          `  <url><loc>${u.loc}</loc><lastmod>${nowIso}</lastmod><changefreq>${u.changefreq}</changefreq><priority>${u.priority}</priority></url>`
      ),
      '</urlset>',
      '',
    ].join('\n');
    res.type('application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(xml);
  });

  const server = http.createServer(app);
  // Keep Node HTTP keep-alive longer than Nginx upstream keepalive (default 60s)
  // to prevent premature upstream resets / DANE proxy connect timeouts.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const prepareEntryHtml = async (
    req: express.Request,
    readTemplate: (templateName: 'index.html' | 'sld.html' | 'tld.html') => Promise<string>
  ): Promise<string> => {
    const host = getRequestHost(req);
    const descriptor = resolveEntryDescriptor({
      hostname: host,
      pathname: req.path,
      queryDomain: typeof req.query.domain === 'string' ? req.query.domain : undefined,
      queryId: typeof req.query.id === 'string' ? req.query.id : undefined,
      headerTarget:
        typeof req.headers['x-cosanostr-target'] === 'string'
          ? req.headers['x-cosanostr-target']
          : undefined,
    });
    const templateFile =
      descriptor.template === 'sld'
        ? 'sld.html'
        : descriptor.template === 'tld'
          ? 'tld.html'
          : 'index.html';

    const [rawHtml, profileLookup] = await Promise.all([
      readTemplate(templateFile),
      descriptor.identifier
        ? quickLookupProfileForOg(descriptor.identifier, 650).catch(() => ({
            npub: null,
            records: [] as string[],
          }))
        : Promise.resolve({ npub: null, records: [] as string[] }),
    ]);

    return injectSeoAndOgHtml(rawHtml, {
      origin: getRequestOrigin(req),
      descriptor,
      npub: profileLookup.npub,
      txtRecords: profileLookup.records,
      siteTitle: process.env.SEO_SITE_TITLE,
      siteDescription: process.env.SEO_SITE_DESCRIPTION,
    });
  };

  if (!IS_PROD) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          allowedHosts: true,
          hmr: disableHmr ? false : { server },
          ws: disableHmr ? false : undefined,
        },
        appType: 'custom',
      })
    );
    vitePromise.catch((err) => {
      console.error('Failed to initialize Vite middleware:', err);
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        if (req.method === 'GET' && !isAssetOrInternalPath(req.path)) {
          const accept = String(req.headers.accept || '');
          const isExplicitHtmlEntry =
            req.path === '/' ||
            req.path === '/index.html' ||
            req.path === '/sld.html' ||
            req.path === '/tld.html';
          if (isExplicitHtmlEntry || accept.includes('text/html') || accept === '*/*' || !accept) {
            try {
              const html = await prepareEntryHtml(req, async (file) => {
                const fullPath = path.resolve(__dirname, file);
                const source = fs.readFileSync(fullPath, 'utf-8');
                return vite.transformIndexHtml(req.originalUrl, source);
              });
              res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
              res.send(html);
              return;
            } catch (htmlErr) {
              vite.ssrFixStacktrace(htmlErr as Error);
            }
          }
        }
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        index: false,
      })
    );
    app.get('*', async (req, res, next) => {
      if (isAssetOrInternalPath(req.path)) {
        next();
        return;
      }
      try {
        const html = await prepareEntryHtml(req, async (file) => {
          const targetPath = path.join(distDir, file);
          const fallbackPath = path.join(distDir, 'index.html');
          const resolved = fs.existsSync(targetPath) ? targetPath : fallbackPath;
          if (!fs.existsSync(resolved)) {
            throw new Error('Build output not found. Run npm run build first.');
          }
          return fs.readFileSync(resolved, 'utf-8');
        });
        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
      } catch (e) {
        res.status(404).send(e instanceof Error ? e.message : 'Not found');
      }
    });
  }

  const relayWss = new WebSocketServer({ noServer: true });

  // Custom DNS / DNSSEC / DANE WebSocket Relay Proxy at /ws/relay
  server.on('upgrade', (req, socket, head) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.destroy();
      return;
    }
    if (reqUrl.pathname !== '/ws/relay') {
      return; // Let other handlers (if any) handle non-relay upgrades
    }

    relayWss.handleUpgrade(req, socket, head, async (clientWs) => {
      const targetUrl = reqUrl.searchParams.get('url') || '';
      const dnsParam = reqUrl.searchParams.get('dns') || '';
      const dnssec = reqUrl.searchParams.get('dnssec') === '1';
      const allowLocal = reqUrl.searchParams.get('allowLocal') === '1';

      const dnsServers = dnsParam
        ? dnsParam.split(',').map((s) => s.trim()).filter(Boolean)
        : DEFAULT_DNS_SERVERS.map((d) => d.ip);

      let resolved;
      try {
        resolved = await resolveRelayServer({
          url: targetUrl,
          dnsServers,
          dnssec,
          allowLocal,
        });
      } catch (err) {
        clientWs.close(
          1008,
          err instanceof Error ? err.message.slice(0, 120) : 'Relay resolve error'
        );
        return;
      }

      if (!resolved.valid || !resolved.addresses.length) {
        clientWs.close(1008, (resolved.error || 'Relay resolve failed').slice(0, 120));
        return;
      }

      if (dnssec && resolved.dnssecStatus === 'failed') {
        clientWs.close(1008, 'DNSSEC verification failed for relay');
        return;
      }

      const targetIp = resolved.addresses[0];
      const formattedIp = net.isIP(targetIp) === 6 ? `[${targetIp}]` : targetIp;
      const upstreamUrl = `${resolved.protocol}//${formattedIp}:${resolved.port}${resolved.pathname}`;
      const defaultPort = resolved.protocol === 'wss:' ? 443 : 80;
      const hostHeader =
        resolved.port === defaultPort ? resolved.host : `${resolved.host}:${resolved.port}`;

      const dnssecVerified =
        resolved.dnssecStatus === 'verified' ||
        resolved.dnssecStatus === 'ad_authenticated';
      const rawTlsa = resolved._rawTlsa || [];
      const canUseDane =
        resolved.protocol === 'wss:' && dnssecVerified && rawTlsa.length > 0;

      const wsOpts: WebSocket.ClientOptions & {
        servername?: string;
        rejectUnauthorized?: boolean;
      } = {
        headers: { Host: hostHeader },
        handshakeTimeout: 6000,
      };
      if (resolved.protocol === 'wss:') {
        wsOpts.servername = resolved.host;
        wsOpts.rejectUnauthorized = !canUseDane;
      }

      const pendingFrames: Array<WebSocket.RawData> = [];
      let upstreamReady = false;
      const upstream = new WebSocket(upstreamUrl, wsOpts);

      upstream.on('open', () => {
        if (canUseDane) {
          const rawSock = (upstream as unknown as { _socket?: TLSSocket })._socket;
          const peerCert = rawSock?.getPeerCertificate?.(true);
          if (!peerCert?.raw || !verifyCertificateWithTlsa(peerCert.raw, rawTlsa)) {
            upstream.close(1008, 'DANE TLSA verification failed');
            clientWs.close(1008, 'DANE TLSA verification failed');
            return;
          }
        }
        upstreamReady = true;
        while (pendingFrames.length > 0) {
          const frame = pendingFrames.shift();
          if (frame !== undefined && upstream.readyState === WebSocket.OPEN) {
            upstream.send(frame.toString());
          }
        }
      });

      upstream.on('message', (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(isBinary ? data : data.toString());
        }
      });

      upstream.on('close', (code, reason) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(code >= 1000 && code <= 4999 ? code : 1000, reason.toString());
        }
      });

      upstream.on('error', (err) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(1011, err.message.slice(0, 120));
        }
      });

      clientWs.on('message', (data) => {
        if (upstreamReady && upstream.readyState === WebSocket.OPEN) {
          upstream.send(data.toString());
        } else if (pendingFrames.length < 32) {
          pendingFrames.push(data);
        }
      });

      clientWs.on('close', () => {
        if (
          upstream.readyState === WebSocket.OPEN ||
          upstream.readyState === WebSocket.CONNECTING
        ) {
          upstream.close();
        }
      });

      clientWs.on('error', () => {
        upstream.terminate();
      });
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Cosa Nostr server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

# COSA NOSTR

A privacy-first **Nostr client** built to solve decentralized naming. Cosa Nostr resolves **Handshake (HNS)**, **ICANN DNS**, and **Ethereum Name Service (ENS)** identities directly from TXT records and HNS/ENS-enabled NIP-05, alongside encrypted messaging, private/public follows, Zaps, Duress PIN protection, and dynamic **Nostr Passport OpenGraph** share cards.

---

## Key Features & Functionality

### 1. Decentralized Naming & Instant Profile URLs
- **Handshake TLD Subdomains (`tld.html`)**: Visiting `https://hnstld.cosanostr` (e.g. `https://nind.cosanostr`) opens `tld.html`, queries the HNS TLD's TXT records for `nostr:npub1...` (plus `pfp:`, `bg:`, `ln:`, social accounts, and wallet addresses), and renders the Nostr profile immediately inside the full app shell.
- **DNS, HNS SLD & ENS Paths (`sld.html`)**: Visiting `https://cosanostr/domain.com`, `https://cosanostr/vitalik.eth`, or `https://cosanostr/alice.hns` opens `sld.html`, performs instant TXT / ENS resolution, and loads the profile and feed while keeping full navigation intact.
- **HNS/ENS-Enabled NIP-05**: Resolves `user@domain` via `.well-known/nostr.json` routed over configurable HNS/DNS/ENS servers (`82.68.70.162`, `51.24.7.1`, local `127.0.0.1:5350`, etc.) with optional **DNSSEC** and **DANE/TLSA** certificate verification.
- **Automatic Profile Configuration**: Parses TXT records (`nostr:`, `pfp:`, `bg:`, `ln:`, `x:`, `tg:`, `gh:`, `matrix:`, `btc:`, `xmr:`, `eth:`, `hns:`, etc.) to populate avatar, cover banner, Lightning Zap address, verified social links, and crypto wallet QR codes.

### 2. Privacy, Security & Graph Control
- **Private vs. Public Follows**: Keep follows stored privately on-device (`localStorage`) or toggle public on-Nostr **Kind-3** contact list publishing per account.
- **Encrypted Direct Messages**: Supports **NIP-17** (NIP-44 gift-wrapped rumors, default) and **NIP-04** fallback, plus blocklist/whitelist DM policies.
- **Private Bookmarks**: Save notes locally without broadcasting (optionally sync NIP-51 `kind:10003` when desired).
- **Primary PIN & Duress PIN**: Optional salted PBKDF2-SHA256 app lock; entering the **Duress PIN** silently wipes the local key vault, private follows, bookmarks, and cached events and opens a clean decoy keypair.
- **Signers & Amber Integration**: Create/import keys (AES-GCM encrypted vault), **NIP-07** browser extensions, **NIP-46** remote bunker / Amber QR, and **NIP-55** native Android signer (APK).

### 3. Relays, Zaps & App Directory
- **HNS-Enabled Relays**: Proxy WebSocket relay traffic through `/ws/relay` using custom DNS servers with optional RFC 4034 **DNSSEC** + **DANE TLSA** pinning (`_443._tcp`).
- **Lightning Zaps**: Built-in **NIP-57** zaps via NWC, NIP-60 Cashu, WebLN, or direct LNURL invoice QR codes.
- **Apps Directory**: Editable Nostr application catalog (`public/apps-store.json` + external HNS JSON feeds).

### 4. SEO & Dynamic Nostr Passport OpenGraph Images
- **Dynamic Passport OG Cards (`/api/og/passport.png`)**:
  - Sharing `https://hnstld.cosanostr` serves a custom `1200×630` PNG Passport card displaying `"hnstld"`, resolved `npub` (when available), and official Nostr icons.
  - Sharing `https://cosanostr/domain.com` serves a custom `1200×630` PNG Passport card displaying `"domain.com"`, share URL, and official Nostr icons.
- **Default Social Banner**: Served at `/api/og/default.png` and `/og-default.png`.
- **In-App SEO & OG Settings**: Customize canonical origin, site title, meta description, keywords, indexing (`robots`), and preview/download Passport OG cards directly from **Settings → SEO & Social Sharing (OpenGraph)** or a profile's **QR / OG Passport** modal.

---

## How to Use

1. **Search or Visit Directly**:
   - Type any HNS name (`nind`), domain (`dergigi.com`), ENS (`vitalik.eth`), NIP-05 (`user@domain`), or `npub1...` in the search bar, or navigate directly via `https://hnstld.cosanostr` / `https://cosanostr/domain.com`.
2. **Sign In**:
   - Open **Log In / Create Account** to generate a keypair, import an `nsec` into an encrypted vault, pair via NIP-07, or scan an Amber NIP-46 QR.
3. **Configure DNS & Relays**:
   - Open **Settings → DNS & HNS Resolver** to pick your HNS/DNS/ENS IP (`82.68.70.162`, local `127.0.0.1:5350`, etc.), toggle DNSSEC/DANE relay resolution, and test endpoints live.
4. **Share Profiles**:
   - Click the **Share** icon or **QR** button on any profile to copy its canonical web link (`https://hnstld.cosanostr` / `https://cosanostr/domain.com`), display its QR code, or inspect/download its **OG Passport** card.

---

## Multi-Entry Web Architecture

| Entry / Endpoint | Role |
| :--- | :--- |
| `index.html` | Primary Cosa Nostr SPA shell (`/`, `/explore`, `/messages`, `/apps`, `/settings`) |
| `sld.html` | Path-based TXT profile entry point (`https://cosanostr/domain.com`, `https://cosanostr/vitalik.eth`) |
| `tld.html` | Wildcard HNS subdomain entry point (`https://hnstld.cosanostr`) |
| `server/ogPassport.ts` | Server-side SVG-to-PNG Passport & default OG banner renderer (`@resvg/resvg-js`) |
| `server/seoOg.ts` | HTML SEO/OG meta-tag injection, quick TXT `npub` lookup, and route classification |
| `server/dnsLite.ts` & `server/dnsNip05.ts` | RFC 1035/EDNS0 DNS wire client, RFC 4034 DNSSEC validator, DANE TLSA matcher, ENS & LNURL helpers |
| `deploy/nginx-cosanostr.conf` | Ready-to-use Nginx reverse proxy & wildcard vhost configuration |

---

## Development Commands

```bash
npm install      # Install dependencies
npm run dev      # Start Express + Vite dev server on http://localhost:3000
npm test         # Run unit & integration tests (tsx --test tests/*.test.ts)
npm run lint     # TypeScript typecheck (tsc --noEmit)
npm run build    # Build multi-entry production bundle (index.html, sld.html, tld.html) into dist/
npm start        # Run production server (PORT=3000)
```

---

## VPS Deployment Guide (`https://cosanostr` + Nginx)

1. **Install Node.js 22 LTS (Required)**
   Vite 8 and native TypeScript execution (`node server.ts`) require **Node.js `>=22.12.0`** (Ubuntu/Debian default `apt` Node packages are too old and fail with `SyntaxError: Unexpected token '.'` in `vite.js`). Install Node 22 LTS on your VPS:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   node -v   # Should print v22.x.x
   ```
2. **DNS / Handshake On-Chain Records**:
   - In your HNS domain zone for `cosanostr`, point `@` (`A`/`AAAA`) and `*` wildcard (`A`/`AAAA`) to your VPS IP.
   - If using **DANE/TLSA** (for Handshake TLS via `letsdane` / Fingertip / HNS browsers), publish your `_443._tcp` TLSA record matching your server certificate.
3. **Build & Run App on VPS (Port 6666)**:
   ```bash
   git clone <your-repo-url> /var/www/cosanostr
   cd /var/www/cosanostr
   rm -rf node_modules dist
   npm install
   npm run build
   ls dist
   ```
   Install and start the `systemd` unit on port `6666`:
   ```bash
   sudo cp /var/www/cosanostr/deploy/cosanostr.service /etc/systemd/system/cosanostr.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now cosanostr
   sudo systemctl status cosanostr
   ```
   *(Or test manually with `NODE_ENV=production SEO_CANONICAL_ORIGIN=https://cosanostr PORT=6666 npm start`. If you run Node `<22.18`, use `npx tsx server.ts` instead of `node server.ts`.)*
4. **Configure Nginx**:
   - Copy `deploy/nginx-cosanostr.conf` to `/etc/nginx/sites-available/cosanostr.conf` (configured for upstream `127.0.0.1:6666`), update `ssl_certificate` / `ssl_certificate_key` and `root /var/www/cosanostr/dist`, symlink into `/etc/nginx/sites-enabled/`, test with `nginx -t`, and reload Nginx.
5. **Verify**:
   - `https://cosanostr` -> serves `index.html` + `/api/og/default.png`
   - `https://cosanostr/domain.com` -> serves `sld.html` + resolves `domain.com` TXT records + serves `/api/og/passport.png?id=domain.com&type=sld`
   - `https://hnstld.cosanostr` -> serves `tld.html` + resolves `hnstld` HNS TXT records + serves `/api/og/passport.png?id=hnstld&type=tld`

---

## License — Commercial / Paid Use Only

Copyright © 2026 Cosa Nostr / WVMedia (`info@wvmedia.be`). **All Rights Reserved.**

See [`LICENSE`](./LICENSE) for full terms. No one may use, copy, modify, host, deploy, or distribute this software without a paid written commercial license from the copyright holder (`info@wvmedia.be`).


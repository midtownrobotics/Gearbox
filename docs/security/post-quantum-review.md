# Post-quantum cryptography review

Gearbox (`midtownrobotics/Gearbox`), branch `external-apps-c1` at `76239f73` (pull request #375, which removes OpenID Connect), 9 December 2026. Findings 7 and 8 are fixed in the pull request that adds this review.

## Summary

**Gearbox's own code uses no quantum-vulnerable cryptography in production.** Everything it does itself is symmetric (AES-256-GCM, HMAC-SHA-256), a hash (SHA-256, PBKDF2-SHA-256) or random tokens. A large quantum computer weakens these only by about half their bits of security (Grover's algorithm), which leaves them at about 128 bits: still safe. The one public-key algorithm Gearbox ran itself, RS256 signatures on external apps' OpenID Connect ID tokens, was removed today, before it was released. An RSA key it left in G3ID's test setup was the last RSA in the repository (removed with this review).

**The quantum exposure is in TLS**, which Gearbox doesn't implement: the key agreement and certificates protecting each connection. That's Cloudflare's for every request to `*.frcgearbox.com`, and the runtimes' and other services' for the connections Gearbox's own devices and workers make. An attacker who records traffic today could decrypt it once a large quantum computer exists ("harvest now, decrypt later"), unless the connection used a post-quantum key agreement such as hybrid X25519MLKEM768. Those connections can't be fixed in Gearbox's code, but they can be checked and configured.

So Gearbox isn't "post-quantum" or "pre-quantum" as a whole. Its own cryptography is already quantum-safe. Whether its traffic is depends on each connection's TLS, which should be checked (findings 1 to 4).

A note on urgency: the NSA's CNSA 2.0 timelines are for US national security systems, and no quantum computer can break RSA or elliptic curves today. Harvest-now-decrypt-later is the reason to act on transport early. Signatures and certificates only need replacing before such a computer exists, and that work belongs to Cloudflare, browsers and certificate authorities.

## How the review was done

- Searched every source file outside `vendor/` for cryptographic primitives: Web Crypto (`crypto.subtle`), Node's `crypto`, and the names of public-key and legacy algorithms (RSA, ECDSA, ECDH, Ed25519, X25519, SHA-1, MD5, bcrypt, scrypt, Argon2, JWT algorithms).
- Read each use in context, and each place a Gearbox component makes or accepts a network connection.
- Out of scope: the systems Gearbox runs on or calls (Cloudflare, Slack, Discord, Google, GitHub, Steam, Onshape, Share-A-Cart), which are listed only where Gearbox depends on them; `vendor/` (AdvantageScope); a team's own external app servers.

## Ratings

| Rating | Meaning |
| --- | --- |
| **Act** | Exposed to a future quantum computer, and Gearbox can change or check it |
| **Check** | Probably fine, but depends on a version or setting that should be confirmed |
| **Clean up** | No quantum exposure; a small fix found along the way |
| **Safe** | Quantum-safe as it is |

## Findings

### 1. TLS from members' browsers to Cloudflare (Check)

Every page and API call (`<team>.frcgearbox.com`, `id.`, `admin.`, external apps' `<app>-external-<team>`) ends at Cloudflare's edge. Session cookies (`__Host-g3_session`, `__Host-g3_app_session`), passwords on email sign-in, and members' names, emails and team data all travel over it.

- **Exposure:** harvest now, decrypt later, if a connection's key agreement is classical (X25519 or P-256 alone).
- **Today:** Cloudflare has offered hybrid post-quantum key agreement to browsers that support it by default since 2023. Current Chrome, Edge, Firefox and Safari releases offer X25519MLKEM768. Older browsers and devices fall back to classical key agreement, and Gearbox can't force them.
- **Do:** confirm in the Cloudflare dashboard (or on Cloudflare Radar) the share of requests to the zone that used post-quantum key agreement, and that no zone setting turns it off. Nothing to change in code.

### 2. Connections the edge agent makes from a team's box (Check)

`devices/edge-agent` (Bun, built with `bun build --compile`) keeps a WebSocket open to Edge's worker (`src/core/link.ts`, `EDGE_WORKER_URL`) and downloads its updates and external apps' service bundles over https (`src/core/update.ts`, `src/core/supervisor.ts`). Print jobs, part lookups and service calls flow over that link, along with the box's key in its first request.

- **Exposure:** harvest now, decrypt later, if Bun's TLS client doesn't offer a post-quantum key agreement.
- **Do:** check which key agreement the deployed agent negotiates (for example by capturing its TLS handshake, or with Cloudflare's logs), and pin a Bun version whose TLS client offers X25519MLKEM768 by default. The box's key itself is a shared secret, checked by its SHA-256 (`devices/edge-agent/src/core/key.ts`, `workers/edge/src/lib/box-key.ts`), so it has no quantum exposure of its own beyond the connection it travels over.

### 3. The pit log downloader's connections (Check)

`devices/pit-log-downloader` (Node 24 or later) uploads match logs to Pit over https.

- **Exposure:** as finding 2, for the logs and its key while they're in transit.
- **Do:** confirm that the Node release it runs offers a post-quantum key agreement by default (Node's bundled OpenSSL decides this), and require that release in `engines`.

### 4. Connections Gearbox's workers make (Check)

Workers call Slack, Discord, Google, GitHub, Steam, Onshape and Share-A-Cart, and the gateway forwards to each external app's server (`workers/gateway/src/external.ts`). Each call carries tokens or member data: bot tokens, OAuth codes, Onshape keys, `X-Gearbox-Member` and `X-Gearbox-Token`.

- **Exposure:** as finding 1, for each outbound connection whose server, or Cloudflare's outbound TLS, doesn't agree on a post-quantum key.
- **Do:** nothing in code. For external apps, the contract (`apps/platform/docs/reference/external-apps.md`) could recommend that teams' servers accept X25519MLKEM768, since member data and tokens reach them.

### 5. SSH to the edge box (Check)

Admins set up the box over SSH (`infra/edge/README.md`).

- **Exposure:** an admin's session (commands, `sudo` passwords typed into it) recorded today.
- **Do:** use a box OS whose OpenSSH negotiates a post-quantum key exchange by default (OpenSSH 9.0 and later use `sntrup761x25519-sha512`; 9.9 and later add `mlkem768x25519-sha256`), and say so in the README. Host keys and user keys (Ed25519, RSA) only need replacing before a quantum computer exists.

### 6. Edge agent updates are integrity-checked, not signed (Check)

The agent checks each update and bundle against a SHA-256 from the manifest it fetches from Edge (`src/core/update.ts`), and Edge only passes bundles with the listed size and hash (`workers/edge/src/routes/install.ts`). Their authenticity therefore rests on the TLS connection to Edge and on Edge itself, not on a code signature.

- **Exposure:** none of its own: SHA-256 is quantum-safe, and TLS server authentication only matters while a connection is being made. This is noted because any code signing added later should use a post-quantum or hybrid signature (ML-DSA or SLH-DSA, possibly alongside Ed25519), so it doesn't need replacing later.

### 7. An RSA key left in G3ID's tests (Clean up: fixed)

`workers/g3id/vitest.config.mts` still generates an RSA-2048 key for `OIDC_SIGNING_KEYS`, which nothing reads since OpenID Connect was removed (`e4e5e1a7`). It's test-only and has no effect in production, but it's the last RSA in the repository and slows each test run.

- **Done:** the key, the `OIDC_SIGNING_KEYS` binding and the `generateKeyPairSync` import are removed.

### 8. The secrets key's length wasn't enforced (Clean up: fixed)

`packages/auth/src/secret-box.ts` encrypts teams' stored secrets (Slack bot tokens, Onshape keys, Share-A-Cart tokens, external apps' gateway secrets) with AES-GCM under each worker's `SECRETS_KEY`. Its comment and every setup step ask for 32 random bytes (AES-256), but `importKey` takes any length, so a 16-byte key would silently give AES-128.

- **Exposure:** AES-256 stays at about 128-bit security against a quantum attacker; AES-128 would fall to about 64 bits against Grover's algorithm. That attack is far beyond any foreseeable machine, but there's no reason to allow it.
- **Done:** `secret-box.ts` refuses a `SECRETS_KEY` that doesn't decode to exactly 32 bytes (`workers/g3id/test/secret-box.test.ts`). Every key made with the documented `openssl rand -base64 32` already is.

### 9. Password hashing is below current guidance (Clean up, not a quantum issue)

`workers/g3id/src/lib/password.ts` stores email sign-in passwords as PBKDF2-SHA-256 with 100,000 iterations and a random salt, and its own TODO plans Argon2. A quantum computer doesn't speed up guessing passwords meaningfully. On classical hardware, OWASP's current guidance for PBKDF2-SHA-256 is 600,000 iterations.

- **Do:** raise the iteration count (stored hashes keep their own count, so old ones still verify), or move to Argon2id as the TODO plans, within Workers' CPU limits.

### 10. Everything else (Safe)

| What | Where | Why it's safe |
| --- | --- | --- |
| Stored secrets: AES-256-GCM, random 96-bit IV per value | `packages/auth/src/secret-box.ts` | Symmetric; about 128-bit security against Grover |
| Session ids, external app sessions, codes and tokens, kept as SHA-256 | `workers/g3id/src/lib/external-apps.ts`, `email-sign-in.ts`, `workers/edge/src/lib/box-key.ts`, `workers/pit/src/downloaders.ts` | Preimage resistance stays at about 128 bits; tokens are 128 to 256 random bits and can only be guessed online |
| OAuth state signed with HMAC-SHA-256 | `workers/g3id/src/routes/auth/github.ts` and the other providers | Symmetric |
| Slack and Onshape request signatures, HMAC-SHA-256 | `packages/slack/src/index.ts`, `workers/shop/src/lib/onshape-webhook.ts` | Symmetric |
| File and bundle integrity, SHA-256 | Edge installs and bundles, season exports, Scouting manuals, the agent's updates | Collision resistance stays at about 85 to 128 bits |
| Short codes: 3-digit kiosk PINs, 4-digit Slack codes, 6-digit email codes | G3ID | Not cryptographic: rate limits and short lives protect them, and a quantum computer doesn't help guess them online |
| ID tokens and JWKS for external apps (RS256) | Removed in `e4e5e1a7`, before release | No longer run |

## Remediation plan

| # | Action | Owner | Effort |
| --- | --- | --- | --- |
| 1 | Confirm in Cloudflare that the zone's visitors get post-quantum key agreement, and record the share | Operators | An hour |
| 2 | Check the edge agent's negotiated key agreement; pin a Bun version that offers X25519MLKEM768 | Edge agent | Half a day |
| 3 | Same for the pit log downloader's Node release; set it in `engines` | Pit log downloader | An hour |
| 4 | Recommend post-quantum key agreement to external app servers in the contract | Docs | An hour |
| 5 | Require a box OS with OpenSSH 9.0 or later in `infra/edge/README.md` | Edge infra | An hour |
| 6 | If edge updates are ever signed, use ML-DSA, SLH-DSA or a hybrid | Edge agent | When it's planned |
| 7 | ~~Remove the unused RSA key from G3ID's test setup~~ Done | G3ID | Minutes |
| 8 | ~~Refuse a `SECRETS_KEY` that isn't 32 bytes~~ Done | `@g3/auth` | Minutes, plus a test |
| 9 | Raise PBKDF2 to 600,000 iterations, or move to Argon2id | G3ID | Half a day |

Findings 7 and 8 are fixed with this review. Findings 1 to 5 are checks and settings outside Gearbox's code; 9 is a classical improvement to plan within Workers' CPU limits.

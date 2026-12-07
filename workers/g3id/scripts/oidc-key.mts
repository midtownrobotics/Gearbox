// SPDX-License-Identifier: AGPL-3.0-only
// Prints a new signing key for ID's OpenID Connect provider (src/lib/oidc.ts), as the JSON
// OIDC_SIGNING_KEYS takes: an array of RSA private keys as JWKs. To replace a key with an overlap,
// put the new one first and keep the old one after it until the tokens it signed have expired
// (an hour).
//   pnpm --filter @g3/worker-g3id oidc:key
import { generateKeyPairSync, randomUUID } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...privateKey.export({ format: "jwk" }), kid: randomUUID() };
console.log(JSON.stringify([jwk]));

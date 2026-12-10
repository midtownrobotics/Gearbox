// SPDX-License-Identifier: AGPL-3.0-only
import { decryptSecret, encryptSecret } from "@g3/auth";
import { describe, expect, it } from "vitest";

// Teams' secrets in D1 (packages/auth/src/secret-box.ts): AES-256-GCM, never a shorter key
// (docs/security/post-quantum-review.md, finding 8).

const key32 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const key16 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));

describe("teams' secrets", () => {
  it("seals and opens a secret, with a new IV each time", async () => {
    const one = await encryptSecret("xoxb-secret", key32);
    const two = await encryptSecret("xoxb-secret", key32);
    expect(one).not.toBe(two);
    expect(await decryptSecret(one, key32)).toBe("xoxb-secret");
  });

  it("takes only a 32-byte key, never AES-128's", async () => {
    await expect(encryptSecret("x", key16)).rejects.toThrow("32 random bytes");
    await expect(encryptSecret("x", undefined)).rejects.toThrow("isn't set");
    const sealed = await encryptSecret("x", key32);
    await expect(decryptSecret(sealed, key16)).rejects.toThrow("32 random bytes");
  });
});

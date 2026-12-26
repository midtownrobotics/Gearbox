// SPDX-License-Identifier: AGPL-3.0-only
// What `cpu-features` (an optional add-on ssh2 tries) is in a service bundle (tsconfig.json's
// `paths`): it isn't there, as ssh2 expects without it. Left out as an external import instead,
// Bun tries to download it when the bundle starts, and a box's read-only disk stops the service.
throw new Error("cpu-features isn't on edge boxes");

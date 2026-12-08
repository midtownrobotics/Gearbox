// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { type Plugin, defineConfig } from "vite";

// One script with everything in it (React, @g3/ui's AppNavBar and its CSS), which the gateway
// serves as it is at /.well-known/gearbox/bar.js on every external app's address
// (workers/gateway/src/team-bar.ts). Built by the gateway's dev, deploy and test scripts, and
// again on every change while `pnpm dev` runs (`vite build --watch`). Beside it, modules any bundler can import: `bar.js` (the script as text) and
// `font.js` (the wordmark's font, packages/ui's Agency FB, as base64).
const BANNER = "/* SPDX-License-Identifier: AGPL-3.0-only */";

const asModules = (): Plugin => ({
  name: "gearbox-bar-modules",
  generateBundle(_options, bundle) {
    const script = Object.values(bundle).find((file) => file.type === "chunk");
    if (!script || script.type !== "chunk") throw new Error("The bar's script wasn't built.");
    this.emitFile({
      type: "asset",
      fileName: "bar.js",
      source: `${BANNER}\nexport default ${JSON.stringify(script.code)};\n`,
    });
    const font = readFileSync(new URL("../ui/src/fonts/agency-fb.ttf", import.meta.url));
    this.emitFile({
      type: "asset",
      fileName: "font.js",
      source: `${BANNER}\nexport default ${JSON.stringify(font.toString("base64"))};\n`,
    });
  },
});

export default defineConfig({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [asModules()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    lib: {
      entry: "src/main.tsx",
      formats: ["iife"],
      name: "GearboxBar",
      fileName: () => "team-bar.client.js",
    },
    rollupOptions: { output: { banner: BANNER } },
  },
});

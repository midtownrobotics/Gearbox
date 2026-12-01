// SPDX-License-Identifier: AGPL-3.0-only
import { siteConfig } from "@g3/site-config/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    siteConfig({
      app: "network",
      productionEnv: { VITE_API_BASE_URL: "/api" },
    }),
    react(),
    tailwindcss(),
  ],
  server: {
    port: 5188,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://localhost:8799",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});

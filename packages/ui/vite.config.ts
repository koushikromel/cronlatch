import preact from "@preact/preset-vite";
import { defineConfig } from "vitest/config";

// `npm run dev` proxies API calls to a local `wrangler dev` (packages/selfhost) on :8787.
export default defineConfig({
  plugins: [preact()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, target: "es2022", assetsInlineLimit: 0 },
  server: { proxy: Object.fromEntries(["/api", "/ping", "/badge", "/auth", "/healthz"].map((p) => [p, "http://127.0.0.1:8787"])) },
  test: { environment: "happy-dom", include: ["test/**/*.test.{ts,tsx}"] },
});

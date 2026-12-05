// Build the deployable self-host bundle: dist/worker.js (one ES module) + dist/ui (dashboard)
// + dist/manifest.json. `npx cronlatch deploy` ships exactly these files.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const here = resolve(import.meta.dirname, "..");
const out = join(here, "dist");
const uiDist = resolve(here, "../ui/dist");
if (!existsSync(join(uiDist, "index.html"))) throw new Error("UI is not built: run `npm run build -w @cronlatch/ui` first");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/**
 * zod re-exports every message locale as `z.locales`, which esbuild can't drop (about 440 KB).
 * cronlatch only uses the default English messages, which zod loads directly from locales/en.js,
 * so the namespace is replaced by one that only contains English.
 */
const onlyEnglishZodLocales = {
  name: "zod-english-only",
  setup(b) {
    b.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) =>
      /[\\/]zod[\\/]/.test(args.importer) ? { path: join(dirname(args.importer), "../locales/en.js"), namespace: "zod-locales" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "zod-locales" }, (args) =>
      ({ contents: `export { default as en } from ${JSON.stringify(args.path)};`, resolveDir: dirname(args.path) }));
  },
};

const result = await build({
  plugins: [onlyEnglishZodLocales],
  entryPoints: [join(here, "src/index.ts")],
  outfile: join(out, "worker.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  external: ["cloudflare:*", "node:*"],
  minify: true,
  sourcemap: false,
  legalComments: "eof",
  metafile: true,
  banner: { js: "// cronlatch self-host worker. AGPL-3.0-or-later. Source: https://github.com/koushikromel/cronlatch" },
});
cpSync(uiDist, join(out, "ui"), { recursive: true });

// `cf build` (run just before this script) turns cloudflare.config.ts into Build Output; its worker
// description is the single source for what `cronlatch deploy` ships: name, compatibility date, assets
// settings, bindings and Durable Object exports.
const described = JSON.parse(readFileSync(join(here, ".cloudflare/output/v1/workers/default/worker.config.json"), "utf8"));
const { manifest: _bundleFiles, ...worker } = described;
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const manifest = { version: pkg.version, worker };
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

const size = statSync(join(out, "worker.js")).size;
const gz = gzipSync(readFileSync(join(out, "worker.js"))).length;
console.log(`selfhost bundle: dist/worker.js ${(size / 1024).toFixed(1)} KB (${(gz / 1024).toFixed(1)} KB gzip), ${Object.keys(result.metafile.inputs).length} inputs; dist/ui copied`);

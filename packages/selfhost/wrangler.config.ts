import { defineWranglerConfig } from "wrangler/experimental-config";

// Build settings `cf` hands to Wrangler's bundler (used by `cf dev`, `cf build` and `npm run deploy`).
export default defineWranglerConfig({
	assetsDirectory: "../ui/dist",
	minify: true,
});

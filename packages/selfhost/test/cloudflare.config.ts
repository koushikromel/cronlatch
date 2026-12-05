import { bindings, defineConfig, exports } from "cf/config";

// Test-only Worker for the vitest pool: the real entry point with fixed credentials.
export default defineConfig({
	worker: {
		name: "cronlatch-selfhost-test",
		compatibilityDate: "2026-11-01",
		entrypoint: "../src/index.ts",
		env: {
			CRONLATCH: bindings.durableObject({ worker: "cronlatch-selfhost-test", exportName: "CronlatchDO" }),
			ADMIN_TOKEN: bindings.text("test-admin-token-0123456789abcdef"),
			ENCRYPTION_KEY: bindings.text("test-encryption-key-0123456789"),
			PUBLIC_URL: bindings.text("https://cron.example.com"),
		},
		exports: { CronlatchDO: exports.durableObject({ storage: "sqlite" }) },
	},
});

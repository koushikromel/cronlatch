import { bindings, defineConfig, exports } from "cf/config";

// Test-only Worker for the vitest pool: the engine's Durable Objects behind worker.ts.
export default defineConfig({
	worker: {
		name: "cronlatch-core-test",
		compatibilityDate: "2026-11-01",
		entrypoint: "./worker.ts",
		env: {
			TENANT: bindings.durableObject({ worker: "cronlatch-core-test", exportName: "Tenant" }),
			SCRATCH: bindings.durableObject({ worker: "cronlatch-core-test", exportName: "Scratch" }),
			ENCRYPTION_KEY: bindings.text("test-encryption-key-0123456789"),
			PUBLIC_URL: bindings.text("https://cron.example.com"),
		},
		exports: { Tenant: exports.durableObject({ storage: "sqlite" }), Scratch: exports.durableObject({ storage: "sqlite" }) },
	},
});

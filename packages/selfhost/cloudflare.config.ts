// Development config. `npx cronlatch deploy` generates its own for production.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "cronlatch",
		compatibilityDate: "2026-11-01",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: [
				"/api/*",
				"/ping/*",
				"/badge/*",
				"/auth/*",
				"/healthz",
			],
		},
		env: {
			// Secrets: `cronlatch deploy` generates and uploads them; locally `cf dev` reads .dev.vars.
			ADMIN_TOKEN: bindings.secret(),
			ENCRYPTION_KEY: bindings.secret(),
			CRONLATCH: bindings.durableObject({
				worker: "cronlatch",
				exportName: "CronlatchDO",
			}),
			ASSETS: bindings.assets(),
		},
		exports: {
			CronlatchDO: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});

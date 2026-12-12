// Cloudflare's Vite plugin builds the Worker (cf dev, cf build and cf deploy
// all use it); it reads cloudflare.config.ts. Added by `cf migrate` in step 12.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// Some packages import Zod as "zod", others as "zod/v4". Bundled
		// separately, that gives two copies of Zod and the Worker stops at
		// startup with "ZodLazy is not a constructor". Pointing "zod/v4" at
		// "zod" keeps one copy. (This was `alias` in wrangler.jsonc.)
		alias: { "zod/v4": "zod" },
	},
});

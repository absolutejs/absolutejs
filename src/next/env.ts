/* `@next/env` for a converted app: Bun loads `.env`, `.env.local` and
 * `.env.<NODE_ENV>` itself, so `loadEnvConfig` has nothing left to do. */

export const loadEnvConfig = (_dir?: string, _dev?: boolean) => ({
	combinedEnv: process.env,
	loadedEnvFiles: []
});

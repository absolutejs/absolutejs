import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'Next.js migration: `absolute migrate --target next` converts a Next.js app (Pages Router or App Router; measured on the Next 16.5 examples) to AbsoluteJS file routes, with `@absolutejs/absolute/next/*` runtime stand-ins for next/link, next/image, next/router, next/navigation, next/head, next/font, next/headers, next/server, next/cache and data functions; plus `publicEnv` (NEXT_PUBLIC_-style env inlining), `.server.tsx` route modules, and a rehackt alias fixing Apollo under Bun',
	symbols: ['BaseBuildConfig']
};

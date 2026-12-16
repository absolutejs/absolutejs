import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`basePath` assumed a proxy in front that strips the prefix. Started directly, or behind a proxy that passes the path through, the app answered 404 for its own URLs: the page asked for `/docs/react/indexes/…` and only `/react/indexes/…` was served. A request under the prefix is now served without it, so the app works both ways, as a Next.js app with `basePath` does on its own. A stripping proxy sees no change. The prefix is stripped once (a route of the app's own at `/docs/intro` under `basePath: '/docs'` is reached as `/docs/docs/intro`), and before every other hook, so the request log and rate limit see each request once.",
	kind: 'fixed',
	summary:
		'An app with `basePath` answers its own prefixed URLs, with or without a stripping proxy'
};

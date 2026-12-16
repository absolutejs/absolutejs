import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: 'A prefetch that failed on the network was meant to resolve to a status-0 response, but it built one with `new Response(null, { status: 0 })`, which browsers reject (they allow 200–599; Bun, where the tests ran, allows 0). The prefetch rejected instead and the page logged "Failed to construct \'Response\': The status provided (0) is outside the range [200, 599]". It now resolves to `Response.error()`, the standard network-error response.',
	kind: 'fixed',
	summary:
		'A failed prefetch no longer throws "The status provided (0) is outside the range" in the browser'
};

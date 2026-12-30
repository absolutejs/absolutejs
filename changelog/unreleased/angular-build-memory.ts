import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Angular builds collect unused compiler data before each uncached AOT compilation and before production vendor bundling. Browser and server bundles still build in parallel.',
	kind: 'fixed',
	summary: 'Reduce peak memory when building Angular pages and islands'
};

import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled and started servers select a production entry without the development rebuild pipeline. Angular page handlers retain the JIT fallback for TypeScript pages without bundling the Angular AOT build API.',
	kind: 'fixed',
	summary:
		'Keep development builds and Angular AOT compilation out of production server bundles'
};

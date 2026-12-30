import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Generated browser indexes and page chunks now load the same versioned vendor modules in compiled applications. This restores Vue form binding and Svelte hydration.',
	kind: 'fixed',
	summary: 'Keep generated page indexes in the compiled client graph'
};

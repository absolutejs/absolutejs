import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Experimental AOT builds now preserve task URLs for native libraries and process workers. Thread workers load only tasks included at compile time. Use --jit for unsupported Compute bundles.',
	kind: 'fixed',
	summary: 'Resolve Compute worker and native task paths in AOT builds'
};

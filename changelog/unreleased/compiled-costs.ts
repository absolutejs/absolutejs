import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Experimental AOT keeps embedded bytes separate from executable modules and verifies shared programs in bounded blocks. JIT skips dependency declarations and reuses directory creation across extraction workers.',
	kind: 'fixed',
	summary: 'Isolate AOT assets and reduce compiled startup work'
};

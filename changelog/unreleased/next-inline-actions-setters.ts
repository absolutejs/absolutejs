import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"The Next.js conversion moves inline `'use server'` functions that use a top-level variable their file assigns again: the variable moves to the shared module with a setter beside it, reads stay as they were (imports are live), and each write in the page and the actions becomes a call to the setter (`hits += 1` becomes `setHits(hits + 1)`)."
};

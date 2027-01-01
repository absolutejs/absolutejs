import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Concurrent starts publish a complete verified runtime directory atomically. The debug stub applies only to package imports, preserving embedded files and similarly named dependencies.',
	kind: 'fixed',
	summary: 'Protect embedded files during compilation and concurrent startup'
};

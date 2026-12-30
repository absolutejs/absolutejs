import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';
export const change: Change<typeof Api> = {
	detail: 'Use absolute run-aot with an independently trusted manifest digest and an explicit Bun executable. Rebuild preview pairs for the version 2 manifest, which includes the native module ABI.',
	kind: 'added',
	summary: 'Verify shared AOT programs before Linux startup'
};

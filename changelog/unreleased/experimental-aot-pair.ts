import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Use absolute compile --aot on the target host with Bun 1.5 to build a standalone executable and a shared program for the exact same runtime. The first experimental fixtures cover a prerendered page and dynamic API routes. Use --jit for the existing production path while framework coverage is in progress.',
	kind: 'added',
	summary: 'Experiment with standalone and shared AOT outputs from one build'
};

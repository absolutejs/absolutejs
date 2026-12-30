import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Standalone JIT and experimental AOT builds bundle registered server components so startup no longer reads the source registry. Generated Angular islands are linked for browser hydration when a project uses partial compilation.',
	kind: 'fixed',
	summary: 'Render mixed-framework islands in compiled applications'
};

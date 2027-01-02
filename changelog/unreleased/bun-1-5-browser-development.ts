import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'AbsoluteJS now offers the verified 1.5.0+absolute.1 build for React Fast Refresh. Bun 1.5 can select production dependencies during development. That prevented React Fast Refresh from starting and could leave other islands on the same page without event handlers. The dev server now selects development mode for browser bundles, shared dependencies and hot updates, and rebuilds older cached vendor bundles.',
	kind: 'fixed',
	summary:
		'Keep React Fast Refresh and mixed-framework islands working on Bun 1.5'
};

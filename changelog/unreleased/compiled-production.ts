import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled listeners drain active requests and run stop hooks. The public asset table follows the production static policy. AOT request logs include project locations when both compiler maps are available.',
	kind: 'fixed',
	summary:
		'Align standalone assets, error reporting and shutdown with production'
};

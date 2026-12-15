import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'Angular: @defer (hydrate never) and other incremental-hydration triggers work on Angular pages: the block is server-rendered, the rest of the page hydrates, and with hydrate never its component code is never downloaded'
};

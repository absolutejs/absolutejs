import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled servers stage browser assets in batches of four before publishing a new archive. Existing retention and rollback limits still apply.',
	kind: 'changed',
	summary: 'Batch first-launch browser asset writes'
};

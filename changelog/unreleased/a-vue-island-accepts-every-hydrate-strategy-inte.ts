import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		'A Vue <Island> accepts every hydrate strategy: `interaction` and `{ media: \'…\' }` threw "Unknown island hydrate mode"',
	symbols: ['Island']
};

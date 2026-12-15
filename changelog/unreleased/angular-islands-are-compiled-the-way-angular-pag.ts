import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		"Angular islands are compiled the way Angular pages are: ahead of time in a production build, and in dev with signal inputs, models and outputs visible to Angular's JIT compiler. An island with a signal input() now renders and hydrates (before, its value was dropped on the server and the browser failed with NG0315), an @Input() island no longer needs experimentalDecorators in the project's tsconfig, and every input an island declares takes its prop, including one that first appears on a refresh. Angular pages in dev get the same signal-input support."
};

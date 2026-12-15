import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"A refresh gives islands their new props and they keep their state, on React, Vue, Svelte, Angular, client: 'none', HTML and HTMX pages (a React page used to blank its islands, the others kept the old props)"
};

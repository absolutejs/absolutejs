import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"`absolute build` prints each page's JavaScript, following its imports: up front (the entry plus every shared chunk, vendor module and runtime it imports) and later (reached through `import()`), gzipped and raw, for React, Svelte, Vue and Angular pages and the scripts HTML and HTMX pages link. `sizeBudgets.pages` gives pages a budget by name, with `*` patterns, and the build fails when one is over; `absolute analyze --check` checks them too and `absolute analyze --pages` lists every page. The dev toolbar's Page panel shows the current page's cost from the last build.",
	symbols: []
};

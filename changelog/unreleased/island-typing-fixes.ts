import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		"Svelte's published `Island.svelte` declaration imported its props type from a module that does not export it, so its props were `any`; it imports them from the types that do. `absolute typecheck` adds the island registry named in absolute.config.ts to its svelte-check and Angular checks, which read only their framework's folders and so never saw it. An Angular build error now names its file, line and column, where it gave only the message."
};

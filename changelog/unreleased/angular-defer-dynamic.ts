import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "On a partially pre-rendered page, a native Angular `@defer` block preceded by `<!-- absolute:stream dynamic -->` is now a per-request hole: the shell keeps its `@placeholder` and each visitor's request fills it, as the same comment does before a Svelte `{#await}`. A comment rather than a `dynamic` trigger because Angular's template parser rejects triggers it does not know, which would show as an error in the Angular Language Service. A `@defer (hydrate …)` block marked this way is a build error, since Angular renders it itself. Lowered `@defer` slot ids now include a hash of their file (`absolute-angular-defer-<hash>-<n>`): two components on one page each numbered their blocks from 0, so one component's streamed content could land in the other's placeholder.",
	kind: 'added',
	summary:
		'Angular `@defer` blocks can be per-request holes in a partially pre-rendered page'
};

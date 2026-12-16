import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: 'An island written in a file-route layout (`layout.tsx`, `layout.svelte`, `layout.vue`, `layout.ts`) now keeps running across the routes under that layout with soft navigation on, with no `persist` key written: the build derives one from the URL the layout wraps plus the island\'s framework and component (`layout:/blog:svelte:Sidebar`). It is the same key in every framework, so a navbar island in the React and the Svelte root layouts is one instance across a navigation between them, keeping its DOM state and getting the incoming page\'s props. Leaving the layout tears it down. An explicit key still wins, and `persist={false}` (Vue `:persist="false"`, Angular `[persist]="false"`) opts an island out. Before, every layout island needed a hand-written key, and without one it was unmounted and mounted again on each navigation.',
	kind: 'added',
	summary:
		'Layout islands persist across the routes under the layout automatically, in every framework',
	symbols: [
		'Island',
		'IslandRenderProps',
		'RuntimeIslandRenderProps',
		'TypedIslandRenderProps',
		'UnregisteredIslandRenderProps'
	]
};

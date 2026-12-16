import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"`<Island>` is checked against your island registry in React, Svelte, Vue and Angular pages: an island that is not registered, a prop of the wrong type, an extra prop or a missing one is a type error, reported by `absolute typecheck` and in the editor. Declare the registry once, beside it: `declare module '@absolutejs/absolute/islands' { interface IslandRegistration { registry: typeof islandRegistry } }`. The type comes from the registry's source, so it is current the moment the file is saved, with no build. Until it is declared, `<Island>` takes anything, as before. An Angular island's props are its inputs — signal `input()`s and `model()`s, or the data fields of a component that uses `@Input()` — all optional, since an input's type does not say whether it is required.",
	symbols: [
		'AngularIslandProps',
		'Island',
		'IslandComponentName',
		'IslandFrameworkName',
		'IslandPropsOf',
		'IslandRegistration',
		'IslandRenderProps',
		'RegisteredIslandRegistry',
		'UnregisteredIslandRenderProps'
	]
};

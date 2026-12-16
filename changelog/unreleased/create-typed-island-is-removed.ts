import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'breaking',
	migration: {
		instruction:
			"Replace `createTypedIsland(islandRegistry)` with the framework's own `Island`, and declare the registry once beside it so `Island` is checked against it: `declare module '@absolutejs/absolute/islands' { interface IslandRegistration { registry: typeof islandRegistry } }`.",
		manual: true
	},
	summary:
		'`createTypedIsland` is removed from every framework: `<Island>` itself is typed once the registry is declared',
	symbols: ['createTypedIsland', 'IslandRegistration']
};

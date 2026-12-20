import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`IslandSlot.svelte` shipped in the package without an entry in `exports`, so a Svelte component could not import it. Import it from `@absolutejs/absolute/svelte/IslandSlot.svelte`, next to `Island.svelte`. A test now checks that every Svelte component the package ships can be imported.",
	kind: 'fixed',
	summary: 'IslandSlot can be imported in Svelte components',
	symbols: ['IslandSlot']
};

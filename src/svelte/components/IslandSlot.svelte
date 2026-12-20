<script lang="ts">
	/* Where an island places content the page rendered on the server for
	 * it (docs/ISLAND_SLOTS_PLAN.md). It renders an empty
	 * `<absolute-slot>`; the content arrives with the page and stays the
	 * page's, never the island's props.
	 *
	 *   {#if tab === 0}<IslandSlot name="first" />{:else}<IslandSlot name="second" />{/if}
	 *
	 * Keyed by its name, so a slot whose name changes is a new element and
	 * each slot keeps its own content. `hidden` keeps a slot in the
	 * page without showing it. */
	import type { IslandSlotProps } from '../../../types/island';

	let { hidden, name }: IslandSlotProps = $props();
</script>

{#key name}
	<absolute-slot {hidden} {name}></absolute-slot>
{/key}

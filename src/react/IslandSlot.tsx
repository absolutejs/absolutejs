import { createElement } from 'react';
import type { IslandSlotProps } from '../../types/island';
import { ISLAND_SLOT_TAG } from '../core/islandSlots';

/** Where an island places content the page rendered on the server for it
 *  (docs/ISLAND_SLOTS_PLAN.md). It renders an empty `<absolute-slot>`;
 *  the content arrives with the page and stays the page's, never the
 *  island's props.
 *
 *    {tab === 0 ? <IslandSlot name="first" /> : <IslandSlot name="second" />}
 *
 *  The element is keyed by its name, so two slots swapped in one place
 *  are two elements and each keeps its own content. */
export const IslandSlot = ({ hidden, name }: IslandSlotProps) =>
	createElement(ISLAND_SLOT_TAG, { hidden, key: name, name });

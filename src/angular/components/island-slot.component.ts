import { ChangeDetectionStrategy, Component } from '@angular/core';

/** Where an island places content the page rendered on the server for it
 *  (docs/ISLAND_SLOTS_PLAN.md). Import it into an island component and
 *  write the element as it is, with no `CUSTOM_ELEMENTS_SCHEMA`:
 *
 *    <absolute-slot name="first"></absolute-slot>
 *    <absolute-slot [attr.name]="tab() === 0 ? 'first' : 'second'"></absolute-slot>
 *
 *  Its selector is the element itself, so the element Angular renders is
 *  the custom element that takes the slot's content; a slot whose name
 *  changes takes that slot's content. The content arrives with the page
 *  and stays the page's, never the island's props.
 *
 *  No inputs and no host bindings, on purpose: the name is a plain
 *  attribute, set by the island's own template. A host binding here runs
 *  in the package's copy of Angular, and in a production server render
 *  of an Angular island that is not the copy the island's view belongs
 *  to, so it failed with `lView` null. */
@Component({
	changeDetection: ChangeDetectionStrategy.OnPush,
	// Literal, as Angular's compiler reads it: ISLAND_SLOT_TAG in
	// core/islandSlots.ts.
	selector: 'absolute-slot',
	standalone: true,
	template: ''
})
export class IslandSlotComponent {}

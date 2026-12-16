import { ChangeDetectionStrategy, Component } from '@angular/core';

/** The marker around an `@defer (hydrate never)` block, added by the
 *  build: the element every framework's `<Hydrate never>` renders
 *  (core/hydrateRegion.ts). Angular leaves the block's server markup
 *  alone; when the page gets new data in place, the server renders the
 *  block again and the client puts the new markup inside this element.
 *  Not written by hand. */
@Component({
	changeDetection: ChangeDetectionStrategy.OnPush,
	// Literal, as Angular's compiler reads them: REGION_TAG and
	// REGION_ATTRIBUTE in core/hydrateRegion.ts.
	host: { 'data-absolute-region': 'never', style: 'display: contents' },
	selector: 'absolute-region',
	standalone: true,
	template: '<ng-content />'
})
export class HydrateRegionComponent {}

import '@angular/compiler';
import { Component, HostBinding, Input } from '@angular/core';
import type * as i0 from '@angular/core';
import type { RuntimeIslandRenderProps } from '../../types/island';

/* The server's copy. The page lowers the whole element into island markup
 * afterwards (lowerServerIslands.ts), so what it renders is only read:
 * its projected children are the `<absolute-slot name>` content the
 * island's slots get. */
@Component({
	selector: 'absolute-island',
	standalone: true,
	template: '<div></div><ng-content></ng-content>'
})
export class Island {
	@Input() component = '';
	@Input() framework: RuntimeIslandRenderProps['framework'] = 'react';
	@Input() hydrate: RuntimeIslandRenderProps['hydrate'] = 'load';
	@Input() persist: RuntimeIslandRenderProps['persist'] = undefined;
	@Input() props: RuntimeIslandRenderProps['props'] = {};

	declare static ɵfac: i0.ɵɵFactoryDeclaration<Island, never>;
	declare static ɵcmp: i0.ɵɵComponentDeclaration<
		Island,
		'absolute-island',
		never,
		{
			component: { alias: 'component'; required: false };
			framework: { alias: 'framework'; required: false };
			hydrate: { alias: 'hydrate'; required: false };
			persist: { alias: 'persist'; required: false };
			props: { alias: 'props'; required: false };
		},
		Record<string, string>,
		never,
		never,
		true,
		never
	>;

	@HostBinding('attr.data-abs-props')
	get serializedProps() {
		return JSON.stringify(this.props);
	}
}

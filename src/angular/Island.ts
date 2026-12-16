import '@angular/compiler';
import { Component, HostBinding, Input } from '@angular/core';
import type * as i0 from '@angular/core';
import type {
	AngularIslandProps,
	IslandComponentName,
	IslandFrameworkName,
	IslandHydrate
} from '../../types/island';

/* The server's copy. The page lowers the whole element into island markup
 * afterwards (lowerServerIslands.ts), so what it renders is only read:
 * its projected children are the `<absolute-slot name>` content the
 * island's slots get. */
@Component({
	selector: 'absolute-island',
	standalone: true,
	template: '<div></div><ng-content></ng-content>'
})
export class Island<
	Framework extends IslandFrameworkName = IslandFrameworkName,
	Name extends IslandComponentName<Framework> = IslandComponentName<Framework>
> {
	/* Typed against the app's registry (types/island.ts): Angular infers
	 * `Framework` and `Name` from the bound values, so an unknown island,
	 * a missing or extra prop or a prop of the wrong type is a template
	 * error. */
	@Input({ required: true }) component!: Name;
	@Input({ required: true }) framework!: Framework;
	@Input() hydrate: IslandHydrate | undefined = 'load';
	@Input() persist: string | false | undefined = undefined;
	/* Optional, unlike the other frameworks': an island with no props
	 * has always been written without `[props]`, and Angular's compiler
	 * fails the page build for a required input left out. */
	@Input() props: AngularIslandProps<Framework, Name> | undefined = undefined;

	declare static ɵfac: i0.ɵɵFactoryDeclaration<Island, never>;
	declare static ɵcmp: i0.ɵɵComponentDeclaration<
		Island,
		'absolute-island',
		never,
		{
			component: { alias: 'component'; required: true };
			framework: { alias: 'framework'; required: true };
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
		return JSON.stringify(this.props ?? {});
	}
}

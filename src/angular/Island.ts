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
	/* Leave the island out of the page's first response: the content
	 * is the fallback, and the browser fetches the island
	 * (core/deferredIslands.ts). A bare `defer` attribute arrives as ''. */
	@Input() defer: boolean | '' | undefined = undefined;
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
			defer: { alias: 'defer'; required: false };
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

	/* Read by the lowering (lowerServerIslands.ts), which writes a
	 * deferred island's placeholder instead of its markup. */
	@HostBinding('attr.data-abs-defer')
	get deferred() {
		return this.defer === undefined || this.defer === false ? null : '';
	}

	@HostBinding('attr.data-abs-props')
	get serializedProps() {
		return JSON.stringify(this.props ?? {});
	}
}

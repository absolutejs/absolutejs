import * as i0 from '@angular/core';
import { IslandStoreMethods } from './islandStoreMethods';

/* Declared, not decorated, for the reason the browser `Island` is
 * (Island.browser.ts): `Injectable(...)` compiles the provider in the
 * browser with `new Function`, which a strict CSP refuses. These are the
 * partial declarations `ngc` emits, which the app's linker links. Only in
 * the browser entry: unlinked, they compile as the class is defined, and
 * the server loads this package unlinked. */
class IslandStoreImpl extends IslandStoreMethods {
	/* eslint-disable @typescript-eslint/consistent-type-assertions --
	 * The linker reads these calls as written, so their arguments stay
	 * literals; Angular's runtime facade types leave out `minVersion`. */
	static ɵfac: i0.ɵɵFactoryDeclaration<IslandStoreImpl, never> =
		i0.ɵɵngDeclareFactory({
			deps: [],
			minVersion: '12.0.0',
			ngImport: i0,
			target: i0.ɵɵFactoryTarget.Injectable,
			type: IslandStoreImpl,
			version: '21.0.0'
		} as Parameters<typeof i0.ɵɵngDeclareFactory>[0]) as never;
	static ɵprov: i0.ɵɵInjectableDeclaration<IslandStoreImpl> =
		i0.ɵɵngDeclareInjectable({
			minVersion: '12.0.0',
			ngImport: i0,
			providedIn: 'root',
			type: IslandStoreImpl,
			version: '21.0.0'
		} as Parameters<typeof i0.ɵɵngDeclareInjectable>[0]) as never;
	/* eslint-enable @typescript-eslint/consistent-type-assertions */
}

export const IslandStore = IslandStoreImpl;

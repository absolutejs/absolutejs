import {
	type AfterViewInit,
	ElementRef,
	inject,
	type OnChanges
} from '@angular/core';
import * as i0 from '@angular/core';
import type {
	AngularIslandProps,
	IslandComponentName,
	IslandFrameworkName,
	IslandHydrate,
	RuntimeIslandRenderProps
} from '../../types/island';
import { registeredIslandElements } from '../client/islandDisposers';
import {
	capturedDeferredPlaceholders,
	capturedServerIslandElements,
	captureServerIslandElements,
	preserveIslandMarkup
} from '../client/preserveIslandMarkup';
import { serializeIslandAttributes } from '../core/islandMarkupAttributes';

/* The marker attributes that identify which island an element is, and the
 * value the islands runtime reads when one is absent. Two elements that
 * agree on all four are the same island rendered twice — the server's copy
 * and the one this component would otherwise create. */
const ISLAND_SIGNATURE: Readonly<Record<string, string>> = {
	'data-component': '',
	'data-framework': '',
	'data-hydrate': 'load',
	'data-props': '{}'
};

/* Claimed once, by one component instance. Two islands of the same
 * component with the same props have the same signature, so without this
 * the second instance would adopt — and so steal — the element the first
 * already took; each takes the first element nobody has taken yet, in
 * document order, which is the order the instances set up in. This is the
 * claim `claimServerIslandStyleLink` already makes for the same reason.
 *
 * Weak, and never cleared: entries are elements, so a visit's claims fall
 * away with the markup they were made against, and a later visit's
 * elements are new ones. A soft navigation does re-run this page's entry
 * module, but its imports keep their URLs, so this module is not
 * re-evaluated and the set cannot be relied on to reset. */
const claimedIslands = new WeakSet<Element>();

const hasSignature = (element: Element, attributes: Record<string, string>) =>
	Object.entries(ISLAND_SIGNATURE).every(
		([name, fallback]) =>
			(element.getAttribute(name) ?? fallback) ===
			(attributes[name] ?? fallback)
	);

/* Declared, not decorated. A decorated class reaches the browser as JIT
 * metadata, and Angular compiles it there with `new Function` — which a
 * Content-Security-Policy without 'unsafe-eval' (secureHeaders()'s
 * default) refuses, so a production Angular page that used `Island` never
 * hydrated. These are the partial declarations `ngc` emits for a library
 * (generated from the same decorators): the app's build links them to
 * compiled definitions (build/angularLinkerPlugin.ts covers
 * `dist/angular/`), and an unlinked dev build compiles them at runtime as
 * it did the decorators. `version` only gates template syntax; the linker
 * is chosen by `minVersion`. */
export class Island<
	Framework extends IslandFrameworkName = IslandFrameworkName,
	Name extends IslandComponentName<Framework> = IslandComponentName<Framework>
>
	implements AfterViewInit, OnChanges
{
	/* Typed against the app's registry (types/island.ts): Angular infers
	 * `Framework` and `Name` from the bound values, so an unknown island,
	 * a missing or extra prop or a prop of the wrong type is a template
	 * error. */
	component!: Name;
	framework!: Framework;
	defer: boolean | '' | undefined = undefined;
	hydrate: IslandHydrate | undefined = 'load';
	persist: string | false | undefined = undefined;
	/* Optional, unlike the other frameworks': an island with no props
	 * has always been written without `[props]`, and Angular's compiler
	 * fails the page build for a required input left out. */
	props: AngularIslandProps<Framework, Name> | undefined = undefined;

	/* eslint-disable @typescript-eslint/consistent-type-assertions --
	 * The linker reads these calls as written, so their arguments stay
	 * literals. Angular's runtime facade types leave out `minVersion`,
	 * which only the linker reads, and the calls return `unknown`. */
	static ɵfac: i0.ɵɵFactoryDeclaration<Island, never> = i0.ɵɵngDeclareFactory(
		{
			deps: [],
			minVersion: '12.0.0',
			ngImport: i0,
			target: i0.ɵɵFactoryTarget.Component,
			type: Island,
			version: '21.0.0'
		} as Parameters<typeof i0.ɵɵngDeclareFactory>[0]
	) as never;
	static ɵcmp: i0.ɵɵComponentDeclaration<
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
	> = i0.ɵɵngDeclareComponent({
		inputs: {
			component: 'component',
			defer: 'defer',
			framework: 'framework',
			hydrate: 'hydrate',
			persist: 'persist',
			props: 'props'
		},
		isInline: true,
		isStandalone: true,
		minVersion: '14.0.0',
		ngImport: i0,
		selector: 'absolute-island',
		template: '<div #container [attr.ngSkipHydration]="true"></div>',
		type: Island,
		usesOnChanges: true,
		version: '21.0.0',
		viewQueries: [
			{
				descendants: true,
				first: true,
				predicate: ['container'],
				propertyName: 'container',
				static: true
			}
		]
	} as Parameters<typeof i0.ɵɵngDeclareComponent>[0]) as never;
	/* eslint-enable @typescript-eslint/consistent-type-assertions */

	private readonly container?: ElementRef<HTMLElement>;

	private markup = '';

	private readonly host: ElementRef<HTMLElement> = inject(ElementRef);

	/* An island written inside another island's `<absolute-slot>` content.
	 * The server rendered it there, inside the outer island's markup, and
	 * the islands runtime hydrates it in place. This component instance is
	 * the page template's copy of that content, which the outer `Island`
	 * never projects in the browser: if it went looking for its island it
	 * would find the live one and move it into a container that is never
	 * on screen. */
	private isSlotContent() {
		return this.host.nativeElement.closest('absolute-slot') !== null;
	}

	private attributes: Record<string, string> = {};

	ngOnChanges() {
		// Before Angular discards the server's markup, if the islands
		// runtime has not captured it already.
		captureServerIslandElements();
		const runtimeProps = {
			component: this.component,
			framework: this.framework,
			hydrate: this.hydrate,
			persist: this.persist,
			props: this.props ?? {}
		} satisfies RuntimeIslandRenderProps;
		const { attributes, innerHTML } = preserveIslandMarkup(runtimeProps);

		this.attributes = attributes;
		this.markup = `<div ${serializeIslandAttributes(attributes)}>${innerHTML}</div>`;
		this.applyMarkup();
	}

	ngAfterViewInit() {
		this.applyMarkup();
	}

	/* The island this component is about to re-create, if it already exists
	 * as a live instance.
	 *
	 * Angular client-renders this container — `ngSkipHydration`, because
	 * the server replaces the whole `<absolute-island>` element with the
	 * island's markup and there is no host element left for Angular to
	 * hydrate. So the container Angular ends up with is a fresh element,
	 * and the server's container, holding the island the islands bootstrap
	 * already hydrated, is on its way out. Writing markup into the new
	 * container hydrates a SECOND instance and leaves the first running on
	 * detached nodes: two disposers for one element, on every load.
	 *
	 * The disposer registry is the only thing still holding that instance,
	 * so this finds it there and the container adopts it.
	 *
	 * Matched on `data-island-id` first, then a `persist` key — which is
	 * how an island moved in by a navigation is identified — and failing
	 * both, on the island's signature.
	 *
	 * The signature case is the ordinary one, not the exception: the
	 * server emits `data-island-id` only for an island that is itself an
	 * Angular component, because that is the one case where Angular needs
	 * a selector to bootstrap into. A Svelte, React or Vue island on an
	 * Angular page has no id and no persist key, so until this fell back
	 * to the signature, an ordinary island could never be adopted. The
	 * component wrote a second copy of it on every render of the page,
	 * which on a soft navigation back meant the island the navigation
	 * layer had just inserted — already hydrated and running — was left
	 * orphaned on detached nodes while a fresh one took its place. */
	private islandMatcher() {
		const islandId = this.attributes['data-island-id'];
		const persist = this.attributes['data-absolute-persist'];
		if (islandId !== undefined)
			return (element: Element) =>
				element.getAttribute('data-island-id') === islandId;
		if (persist !== undefined)
			return (element: Element) =>
				element.getAttribute('data-absolute-persist') === persist;

		return (element: Element) =>
			!claimedIslands.has(element) &&
			hasSignature(element, this.attributes);
	}

	/* A deferred island's server placeholder (lowerServerIslands.ts), with
	 * the fallback or the island the loader has put in it since. It has
	 * no id to pair on, so it is the first unclaimed placeholder of this
	 * component, in document order, from the document or from those
	 * captured before Angular discarded them. */
	private findPlaceholder(container: HTMLElement) {
		const placeholder = [
			...document.querySelectorAll<HTMLElement>('[data-absolute-defer]'),
			...capturedDeferredPlaceholders()
		].find(
			(element) =>
				!container.contains(element) &&
				!claimedIslands.has(element) &&
				element.getAttribute('data-component') === this.component &&
				element.getAttribute('data-framework') === this.framework
		);
		if (placeholder) claimedIslands.add(placeholder);

		return placeholder;
	}

	/* Whether the container holds this deferred island's placeholder,
	 * adopting it first when it is still elsewhere. */
	private adoptPlaceholder(container: HTMLElement) {
		if (this.defer === undefined || this.defer === false) return false;
		if (container.querySelector('[data-absolute-defer]') !== null)
			return true;
		const placeholder = this.findPlaceholder(container);
		if (placeholder) container.replaceChildren(placeholder);

		return placeholder !== undefined;
	}

	private findLiveIsland(container: HTMLElement) {
		const matches = this.islandMatcher();
		/* The document first: when this runs before the islands bootstrap
		 * has hydrated anything, the island is still the server's markup
		 * sitting in the container Angular is about to discard, and the
		 * registry is empty. Taking it from there keeps ONE element, which
		 * the bootstrap then hydrates once.
		 *
		 * The registry second: by the time a navigation brings a persisted
		 * island in, or the bootstrap has run, the element may be detached
		 * already, and the registry is the only thing still holding it.
		 *
		 * The server's elements, captured by reference, last: Angular may
		 * have discarded the server's island before the bootstrap hydrated
		 * it, leaving it in neither place. Writing a fresh copy then left
		 * the server's element hydrating on detached nodes beside the copy
		 * (client/preserveIslandMarkup.ts). */
		const live = [
			...document.querySelectorAll<HTMLElement>('[data-island="true"]'),
			...registeredIslandElements(),
			...capturedServerIslandElements()
		].find((element) => !container.contains(element) && matches(element));
		if (live) claimedIslands.add(live);

		return live;
	}

	/* New props for the island already in the container: its
	 * `data-props` alone changes, and the islands runtime hands them to
	 * the island, which keeps its state (client/islandPropsUpdates.ts). */
	private giveProps(island: Element) {
		const current = this.attributes['data-props'];
		if (
			current !== undefined &&
			island.getAttribute('data-props') !== current
		)
			island.setAttribute('data-props', current);
	}

	/* Write once.
	 *
	 * This runs from both `ngOnChanges` and `ngAfterViewInit`, and the
	 * `innerHTML === markup` guard below does not stop the second call: by
	 * then the islands runtime has hydrated the island this component
	 * wrote, which adds `data-hydrated` and the component's own rendered
	 * markup, so the container's HTML no longer matches the pristine
	 * string. The second write therefore replaced a live island with a
	 * fresh copy — the first instance orphaned on detached nodes, two
	 * disposers for one element, on every load of every Angular page with
	 * an island. It read as a hydration problem and was not one: the
	 * component was overwriting itself.
	 *
	 * An island already in the container is the signal to leave it alone,
	 * whoever put it there — this component's earlier call, or the
	 * navigation layer moving a persisted island in. */
	private applyMarkup() {
		const container = this.container?.nativeElement;
		if (!container || this.isSlotContent()) return;
		const present = container.querySelector('[data-island="true"]');
		if (present !== null) {
			this.giveProps(present);

			return;
		}
		if (container.innerHTML === this.markup) return;
		if (this.adoptPlaceholder(container)) return;
		const live = this.findLiveIsland(container);
		if (live) {
			container.replaceChildren(live);

			return;
		}
		container.innerHTML = this.markup;
	}
}

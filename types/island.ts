import type { InputSignalWithTransform } from '@angular/core';
import type { RegisteredIslandRegistry } from './islandRegistration';
import type { ServerDataCollector } from './vue';

export type IslandFramework = 'react' | 'svelte' | 'vue' | 'angular' | 'ember';

/** When an island hydrates.
 *
 *  - `load` (default) — as soon as the runtime sees it.
 *  - `idle` — on an idle callback, so it waits for a quiet main thread.
 *  - `visible` — when it scrolls into view.
 *  - `interaction` — on the first pointer, touch, focus or key press on
 *    the island itself. For something heavy that only matters once
 *    someone reaches for it: a date picker, a rich editor, a map.
 *  - `{ media: '(min-width: 48rem)' }` — only while the query matches,
 *    and it hydrates later if the query starts matching. For a widget
 *    that exists on one layout and not another, where `visible` would
 *    still pay for it on the layout that hides it.
 *  - `never` — server markup only; the island's code is never loaded. */
export type IslandHydrate =
	Exclude<IslandHydrateMode, 'media'> | { media: string };

/** What `data-hydrate` holds in the markup: one plain word, `media`
 *  included, whose query travels beside it in `data-hydrate-media`.
 *  Separate from `IslandHydrate` because an attribute is always a string
 *  while an author writes `{ media: '…' }`. */
export type IslandHydrateMode =
	'idle' | 'interaction' | 'load' | 'media' | 'never' | 'visible';

export type AngularIslandComponent = abstract new (...args: never[]) => object;

export type IslandComponentDefinition<Component> = {
	component: Component;
	export?: string;
	source: string;
};

export type IslandRegistryInput = Partial<
	Record<IslandFramework, Record<string, unknown>>
>;

type UnwrapIslandComponent<Component> =
	Component extends IslandComponentDefinition<infer InnerComponent>
		? InnerComponent
		: Component;

type ExtractCallableProps<Component> = Component extends (
	props: infer Props,
	...args: never[]
) => unknown
	? NormalizeProps<Props>
	: Record<string, never>;

type ExtractConstructedProps<Component> = Component extends abstract new (
	props: infer Props,
	...args: never[]
) => unknown
	? NormalizeProps<Props>
	: Record<string, never>;

type ExtractReactProps<Component> =
	ExtractCallableProps<Component> extends infer Props
		? Props extends Record<string, never>
			? ExtractConstructedProps<Component>
			: Props
		: Record<string, never>;

/* `internals` is `never`, not `unknown`: a Svelte 5 `Component` takes a
 * `ComponentInternals`, and under strictFunctionTypes a signature whose
 * first parameter is narrower than `unknown` does not extend one taking
 * `unknown`, so every Svelte 5 island's props came out as `never`. */
type ExtractSvelteProps<Component> = Component extends (
	internals: never,
	props: infer Props,
	...args: never[]
) => unknown
	? NormalizeProps<Props>
	: Component extends abstract new (
				options: { props?: infer Props },
				...args: never[]
		  ) => unknown
		? NormalizeProps<Props>
		: Record<string, never>;

type ReservedVueProps =
	| 'key'
	| 'ref'
	| 'ref_for'
	| 'ref_key'
	| 'class'
	| 'style'
	| 'onVnodeBeforeMount'
	| 'onVnodeMounted'
	| 'onVnodeBeforeUpdate'
	| 'onVnodeUpdated'
	| 'onVnodeBeforeUnmount'
	| 'onVnodeUnmounted';

type ExtractVueProps<Component> = Component extends abstract new () => {
	$props: infer Props;
}
	? NormalizeProps<Omit<Props, ReservedVueProps>>
	: ExtractCallableProps<Component>;

/* An Angular island's props are its inputs. A signal input or model is
 * recognisable by type, and takes the type it accepts (a transform's input
 * type, where it has one). An `@Input()` is not — a decorator leaves no
 * trace in the type — so a component with no signal inputs takes its data
 * fields. Every one is optional: `input.required()` and an input with a
 * default have the same type; Angular itself reports a required input left
 * unset (NG0950). */
type AngularInstance<Component> = Component extends abstract new (
	...args: never[]
) => infer Instance
	? Instance
	: never;

type AngularSignalInputs<Instance> = {
	// Matched with `infer`: the type is invariant in both parameters, so
	// no fixed pair would match every input.
	[
		Key in keyof Instance as Instance[Key] extends InputSignalWithTransform<
			infer _Read,
			infer _Write
		>
			? Key
			: never
	]?: Instance[Key] extends InputSignalWithTransform<infer _Read, infer Write>
		? Write
		: never;
};

type AngularDataFields<Instance> = {
	[
		Key in keyof Instance as Instance[Key] extends (
			...args: never[]
		) => unknown
			? never
			: Key
	]?: Instance[Key];
};

type ExtractAngularProps<Component> =
	AngularInstance<UnwrapIslandComponent<Component>> extends infer Instance
		? keyof AngularSignalInputs<Instance> extends never
			? AngularDataFields<Instance>
			: AngularSignalInputs<Instance>
		: Record<string, never>;

// Glimmer components carry their args through `Args` on the constructor
// signature (`new (owner, args: Args) => object`). Pull from there.
type ExtractEmberProps<Component> =
	UnwrapIslandComponent<Component> extends abstract new (
		owner: never,
		args: infer Args,
		...rest: never[]
	) => unknown
		? NormalizeProps<Args>
		: Record<string, never>;

type ExtractFrameworkProps<
	Framework extends IslandFramework,
	Component
> = Framework extends 'react'
	? ExtractReactProps<UnwrapIslandComponent<Component>>
	: Framework extends 'svelte'
		? ExtractSvelteProps<UnwrapIslandComponent<Component>>
		: Framework extends 'vue'
			? ExtractVueProps<UnwrapIslandComponent<Component>>
			: Framework extends 'angular'
				? ExtractAngularProps<Component>
				: Framework extends 'ember'
					? ExtractEmberProps<Component>
					: never;

type NormalizeProps<Props> =
	Props extends Record<string, unknown> ? Props : Record<string, never>;

export type IslandRegistry<T extends IslandRegistryInput> = T;

export type InferredIslandRegistry<T extends IslandRegistryInput> = {
	[F in keyof T]: T[F] extends Record<string, object>
		? {
				[K in keyof T[F]]: NormalizeProps<
					ExtractFrameworkProps<F & IslandFramework, T[F][K]>
				>;
			}
		: never;
};

export type IslandRegistryFramework<T extends IslandRegistryInput> = Extract<
	keyof T,
	IslandFramework
>;

export type IslandRegistryComponent<
	T extends IslandRegistryInput,
	Framework extends IslandRegistryFramework<T>
> = Extract<keyof NonNullable<T[Framework]>, string>;

export type IslandRegistryProps<
	T extends IslandRegistryInput,
	Framework extends IslandRegistryFramework<T>,
	Component extends IslandRegistryComponent<T, Framework>
> =
	ExtractFrameworkProps<
		Framework,
		NonNullable<T[Framework]>[Component]
	> extends infer Props
		? NormalizeProps<Props>
		: Record<string, never>;

/** Content rendered on the server for an island's `<absolute-slot
 *  name="…">` elements, by slot name. The island places it without
 *  receiving it as a prop, downloading its code or hydrating it
 *  (docs/ISLAND_SLOTS_PLAN.md). `Content` is the host framework's node
 *  type. */
export type IslandSlotsProp<Content> = {
	/** Also send a `<noscript>` copy of the island with each slot's
	 *  content in place, for visitors without JavaScript (who otherwise
	 *  see it after the island, in slot order). Opt-in: the slot content
	 *  is sent twice. On React pages the copy's content is rendered on
	 *  its own, so context providers above the island do not reach it. */
	noscriptSlots?: boolean;
	slots?: Record<string, Content>;
};

export type IslandDeferProp<Content> = {
	/** Leave the island out of the page's first response and send
	 *  `fallback` in its place. On a React page rendered for each visitor
	 *  the island's server render streams in later in the same response;
	 *  everywhere else (a page rendered once for everybody, and every
	 *  Svelte, Vue and Angular page) the browser fetches it, for the
	 *  visitor, while the page is still loading. For an island that is slow to render or differs per
	 *  visitor. Takes slots: the content stays the page's
	 *  and moves into the island once it arrives. */
	defer?: boolean;
	/** What a deferred island shows until it arrives, and keeps if it
	 *  fails. */
	fallback?: Content;
};

/** Props of `<IslandSlot>`, the element an island places a slot's content
 *  in: the slot's name, the key the page gives the content under, and
 *  `hidden` for a slot kept in the page but not shown (a tab). */
export type IslandSlotProps = { hidden?: boolean; name: string };

export type RuntimeIslandRenderProps = {
	component: string;
	framework: IslandFramework;
	/* Either form: this shape is built from authored props in one path
	 * and from parsed markup in another, where `media` has already been
	 * split from its query. The authored API below stays stricter, so
	 * nobody can ask for `media` without saying which. */
	hydrate?: IslandHydrate | IslandHydrateMode;
	/** Keep this island across a cross-framework soft navigation: a page
	 *  that renders an island with the same key gets the live one, with its
	 *  DOM and its state, instead of a fresh copy. The island keeps
	 *  running — it is never unmounted and never hydrated twice — so a
	 *  navbar keeps its open menu, a player keeps playing and a form keeps
	 *  what was typed into it. A page that renders no island with the key
	 *  tears it down like any other.
	 *
	 *  An island written in a file-route layout persists without one: the
	 *  build derives its key from the URL the layout wraps. `false` opts
	 *  such an island out. */
	persist?: string | false;
	props: Record<string, unknown>;
};

export type TypedIslandRenderProps<T extends IslandRegistryInput> = {
	[Framework in IslandRegistryFramework<T>]: {
		[Component in IslandRegistryComponent<T, Framework>]: {
			component: Component;
			framework: Framework;
			hydrate?: IslandHydrate;
			/** See `RuntimeIslandRenderProps['persist']`. */
			persist?: string | false;
			props: IslandRegistryProps<T, Framework, Component>;
		};
	}[IslandRegistryComponent<T, Framework>];
}[IslandRegistryFramework<T>];

/** What `<Island>` takes before an app declares its registry
 *  (`IslandRegistration`): any component, any props. */
export type UnregisteredIslandRenderProps = {
	component: string;
	framework: IslandFramework;
	hydrate?: IslandHydrate;
	/** See `RuntimeIslandRenderProps['persist']`. */
	persist?: string | false;
	props: Record<string, unknown>;
};

/** What `<Island>` takes, in every framework: checked against the app's
 *  registry once it is declared (`IslandRegistration`) — an unknown
 *  component, a missing or extra prop, or a prop of the wrong type is a
 *  type error — and anything until then. */
export type IslandRenderProps =
	RegisteredIslandRegistry extends infer Registry extends IslandRegistryInput
		? TypedIslandRenderProps<Registry>
		: UnregisteredIslandRenderProps;

/* The same check, taken apart for Angular: its template checker sees one
 * input at a time, so `<absolute-island>` is a generic component whose
 * type parameters Angular infers from the bound `framework` and
 * `component`, and `props` is checked against what they name. */

/** A framework the registered registry has islands for (any, before one
 *  is declared). */
export type IslandFrameworkName =
	RegisteredIslandRegistry extends infer Registry extends IslandRegistryInput
		? IslandRegistryFramework<Registry>
		: IslandFramework;

/** An island `Framework` has in the registered registry (any name, before
 *  one is declared). */
export type IslandComponentName<Framework> =
	RegisteredIslandRegistry extends infer Registry extends IslandRegistryInput
		? Framework extends IslandRegistryFramework<Registry>
			? IslandRegistryComponent<Registry, Framework>
			: never
		: string;

/** What `<absolute-island [props]>` takes. Angular's strict template
 *  check infers `Framework` from the bound value; its basic check (a
 *  project without `strictTemplates`) does not, and there the props came
 *  out as `never` and failed the page build. Without a framework to check
 *  against, any props. */
export type AngularIslandProps<Framework, Name> = [Framework] extends [never]
	? Record<string, unknown>
	: IslandPropsOf<Framework, Name>;

/** The props of the island `Name` of `Framework` in the registered
 *  registry (any props, before one is declared). */
export type IslandPropsOf<Framework, Name> =
	RegisteredIslandRegistry extends infer Registry extends IslandRegistryInput
		? Framework extends IslandRegistryFramework<Registry>
			? Name extends IslandRegistryComponent<Registry, Framework>
				? IslandRegistryProps<Registry, Framework, Name>
				: never
			: never
		: Record<string, unknown>;

/** Options for the server island renderer (core/renderIslandMarkup.ts). */
export type RenderIslandOptions = {
	/** Collects a Vue island's `useServerData` results here instead of in
	 *  the request's shared collector, for a render whose results travel
	 *  with the island rather than in the page's head (a deferred island). */
	serverData?: ServerDataCollector;
};

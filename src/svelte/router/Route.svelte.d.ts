import { SvelteComponent, type Snippet } from 'svelte';
import type {
	ExtractRouteParams,
	LazyRouteLoader,
	RouteGuard,
	RouteLoad
} from '../../../types/svelteRouter';

type RouteBaseProps<Path extends string, Data> = {
	path: Path;
	/** Runs before navigating onto this route, after the router's guards
	 *  (and during the server render, where a redirect becomes a 302). */
	guard?: RouteGuard;
	/** The route's data. Runs on the server before the page renders, so
	 *  the HTML has it, and in the browser before a navigation onto the
	 *  route commits. Throw or return `redirect(...)` to redirect; a throw
	 *  renders `error` (status 500, or the error's `status`, on the
	 *  server). */
	load?: RouteLoad<ExtractRouteParams<Path>, Data>;
	/** Rendered while a lazy route's component, or the route's data, loads
	 *  in the browser. */
	pending?: Snippet;
	/** Rendered when a lazy route's loader or the route's `load` rejects.
	 *  `retry` runs it again. */
	error?: Snippet<[unknown, () => void]>;
};

/** Eager route: render a snippet while the route is active, given the
 *  params and what `load` returned. */
type EagerRouteProps<Path extends string, Data> = RouteBaseProps<Path, Data> & {
	content: Snippet<[ExtractRouteParams<Path>, Data]>;
	loader?: never;
	props?: never;
};

/** Lazy route: load the component on first use —
 *  `loader={() => import('./Page.svelte')}`. It receives the route params
 *  (plus `props`, and `data` when the route has a `load`) as props. */
type LazyRouteProps<
	Path extends string,
	Props extends Record<string, unknown>,
	Data
> = RouteBaseProps<Path, Data> & {
	content?: never;
	loader: LazyRouteLoader<Props>;
	props?: Omit<Props, keyof ExtractRouteParams<Path> | 'data'>;
};

type RouteProps<
	Path extends string,
	Props extends Record<string, unknown>,
	Data
> = EagerRouteProps<Path, Data> | LazyRouteProps<Path, Props, Data>;

class Route<
	Path extends string = string,
	Props extends Record<string, unknown> = ExtractRouteParams<Path>,
	Data = undefined
> extends SvelteComponent<RouteProps<Path, Props, Data>> {}

export { Route as default };

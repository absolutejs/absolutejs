import type { ComponentType } from 'react';
import type { FileRouteServerModuleFor } from '../../types/fileRoutes';
import {
	defineFileRouteWith,
	type FileRouteAdapterInput
} from '../core/fileRouteAdapter';
import { assetUnchecked } from '../core/lookup';
import { withBasePath } from '../utils/basePath';
import { appendCurrentRouteHead } from '../utils/fileRouteRef';
import { handleReactPageRequest } from './pageHandler';

type PagePropsOf<PageModule> = PageModule extends {
	default: ComponentType<infer Props>;
}
	? Props
	: never;

type RenderableComponent = ComponentType<Record<string, unknown>>;

/* No `Path` parameter: the route's typed path reaches the adapter through
 * `ServerModule`, which `reactFileRoute` constrains against it. The
 * registered `path` on `FileRouteAdapterInput` is a plain string, because a
 * catch-all or optional route registers a different string than it types
 * against. */
type ReactFileRouteInput<PageModule, ServerModule> = FileRouteAdapterInput & {
	page: () => Promise<PageModule>;
	/** `layout.tsx` modules wrapping this route, outermost first. */
	layouts?: readonly (() => Promise<unknown>)[];
	server?: () => Promise<ServerModule>;
};

const isReactComponent = (value: unknown): value is RenderableComponent =>
	typeof value === 'function' ||
	(typeof value === 'object' && value !== null && '$$typeof' in value);

const defaultExportOf = (module: unknown) =>
	typeof module === 'object' && module !== null
		? Reflect.get(module, 'default')
		: undefined;

/* The page wrapped in its layouts, innermost last.
 *
 * `reduceRight` over an outermost-first chain puts the first layout on the
 * outside, which is the order the hydration index composes them in too —
 * they have to agree, or the client rebuilds a different tree than the
 * server sent and React discards the whole thing. */
const composeLayouts = async (
	Page: RenderableComponent,
	layouts: readonly (() => Promise<unknown>)[],
	source: string
) => {
	const { createElement } = await import('react');
	const loaded = await Promise.all(layouts.map((load) => load()));
	const components = loaded.map((module, index) => {
		const Layout = defaultExportOf(module);
		if (!isReactComponent(Layout)) {
			throw new Error(
				`Layout ${index + 1} of ${layouts.length} for file route ${source} has no default-exported React component.`
			);
		}

		return Layout;
	});

	const Composed = (props: Record<string, unknown>) =>
		components.reduceRight(
			(node, Layout) => createElement(Layout, null, node),
			createElement(Page, props)
		);

	return Composed;
};

/* For a route with `ssr = false`: a component to hand the page handler
 * in place of the page, so the page's module is never imported on the
 * server. Importing it is the thing such a route often cannot survive —
 * a library that touches `window` as it loads fails at import, long
 * before any render. The handler never renders this; it only reads the
 * name. */
const unrenderedPage = (name: string) => {
	const Unrendered = () => null;
	Object.defineProperty(Unrendered, 'name', { value: name });

	return Unrendered;
};

/* The stylesheet the build made from the CSS this page imports (its
 * own, its layouts', a converted Next app's `_app`), linked from the
 * head. A React page writes its own `<head>`, and nothing put this one
 * there: in production the CSS was built and never loaded. (In dev the
 * on-demand page build links it.) */
const linkPageStylesheet = (manifest: Record<string, string>, name: string) => {
	const href = manifest[`${name}BundledCSS`];
	if (href)
		appendCurrentRouteHead([
			{ html: `<link rel="stylesheet" href="${withBasePath(href)}">` }
		]);
};

/** One React file route, as written by the generated route module. The
 *  type arguments check the route at compile time: `ServerModule`'s `load`
 *  must accept this path's params and return the page component's props
 *  (and must exist when the page has required props). */
export const reactFileRoute = <
	Path extends string,
	PageModule extends { default: unknown },
	ServerModule extends FileRouteServerModuleFor<Path, PagePropsOf<PageModule>>
>(
	route: ReactFileRouteInput<PageModule, ServerModule>
) =>
	defineFileRouteWith(
		'react',
		route,
		async ({ client, manifest, props, request, ssr }) => {
			linkPageStylesheet(manifest, route.name);
			if (ssr === false)
				return handleReactPageRequest<Record<string, unknown>>({
					index: assetUnchecked(manifest, `${route.name}Index`),
					Page: unrenderedPage(route.name),
					props,
					request,
					ssr: false
				});
			const { default: Page } = await route.page();
			if (!isReactComponent(Page)) {
				throw new Error(
					`File route ${route.source} has no default-exported React component.`
				);
			}
			const { layouts } = route;
			const Rendered =
				layouts && layouts.length > 0
					? await composeLayouts(Page, layouts, route.source)
					: Page;

			return handleReactPageRequest<Record<string, unknown>>({
				...(client === 'none'
					? { client }
					: {
							index: assetUnchecked(
								manifest,
								`${route.name}Index`
							)
						}),
				Page: Rendered,
				props,
				request
			});
		}
	);

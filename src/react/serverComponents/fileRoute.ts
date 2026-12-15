import type {
	FileRouteParams,
	FileRouteServerModuleFor
} from '../../../types/fileRoutes';
import {
	defineFileRouteWith,
	type FileRouteAdapterInput
} from '../../core/fileRouteAdapter';
import { assetUnchecked } from '../../core/lookup';
import { REACT_SERVER_PAGE_MANIFEST_SUFFIX } from './constants';
import { handleReactServerPageRequest } from './pageHandler';

/* A file route whose page is a React Server Component
 * (`<reactServerComponentsDirectory>/routes/**`). See
 * docs/FILE_ROUTER_PLAN.md and docs/REACT_SERVER_COMPONENTS_PLAN.md.
 *
 * The page and its layouts are never imported here: the RSC pass built
 * them into the route's react-server bundle (`<name>RSC`), layouts
 * composed around the page on the server, and this hands that bundle to
 * `handleReactServerPageRequest`. Importing a server component into the
 * app's own server would run it under the wrong React build. */

/** What a Next App Router page receives as `params` and `searchParams`:
 *  a promise of the value (Next 15 and later), which is also the value
 *  itself, so a page written for Next 14 (`params.slug`) and one written
 *  for Next 15 (`(await params).slug`, `use(params)`) both work. */
export type AwaitableProps<Value extends object> = Promise<Value> & Value;

/** A page's search params, as a Next App Router page receives them: a
 *  key given more than once is an array. */
export type ReactServerSearchParams = Record<string, string | string[]>;

/** The props an RSC file route's page is rendered with, besides what its
 *  `load` returns. */
export type ReactServerRouteProps<Path extends string = string> = {
	params: AwaitableProps<FileRouteParams<Path>>;
	searchParams: AwaitableProps<ReactServerSearchParams>;
};

/** The props an RSC file route's layout is rendered with. */
export type ReactServerLayoutProps<Path extends string = string> = {
	children?: unknown;
	params: AwaitableProps<FileRouteParams<Path>>;
};

type PagePropsOf<PageModule> = PageModule extends {
	default: (props: infer Props) => unknown;
}
	? Props
	: never;

/* What `load` supplies: the page's props minus the ones the route
 * itself passes. */
type LoadPropsOf<Props> = Omit<Props, keyof ReactServerRouteProps>;

const awaitable = <Value extends object>(value: Value) => {
	const promised: AwaitableProps<Value> = Object.assign(
		Promise.resolve(value),
		value
	);

	return promised;
};

/* `URLSearchParams` as an object: one value as a string, a repeated key
 * as every value in order, as Next passes them. */
const searchParamsOf = (request: Request) => {
	const result: ReactServerSearchParams = {};
	for (const [key, value] of new URL(request.url).searchParams) {
		const existing = result[key];
		if (existing === undefined) result[key] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else result[key] = [existing, value];
	}

	return result;
};

/** One React Server Components file route, as written by the generated
 *  route module. The type arguments check the route at compile time, as
 *  `reactFileRoute`'s do: `ServerModule`'s `load` must accept this path's
 *  params and return the page's props other than `params` and
 *  `searchParams`, which the route supplies. */
export const reactServerFileRoute = <
	Path extends string,
	PageModule extends { default: unknown },
	ServerModule extends FileRouteServerModuleFor<
		Path,
		LoadPropsOf<PagePropsOf<PageModule>>
	>
>(
	route: FileRouteAdapterInput & { server?: () => Promise<ServerModule> }
) =>
	defineFileRouteWith(
		'react-server',
		route,
		async ({ manifest, params, props, request }) =>
			handleReactServerPageRequest<Record<string, unknown>>({
				page: assetUnchecked(
					manifest,
					`${route.name}${REACT_SERVER_PAGE_MANIFEST_SUFFIX}`
				),
				props: {
					...props,
					params: awaitable({ ...params }),
					searchParams: awaitable(searchParamsOf(request))
				},
				request
			})
	);

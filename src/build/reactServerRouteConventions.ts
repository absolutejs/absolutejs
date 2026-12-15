import { relative, sep } from 'node:path';
import type {
	FolderNotFound,
	FrameworkConventionEntry,
	RouteFolderConventions
} from '../../types/conventions';
import { scanFileRouteRoot } from './fileRoutes';
import { scanRouteFolderConventions } from './routeFolderConventions';

/* A React Server Components route folder's `error` and `not-found`, as
 * the conventions map holds them (docs/FILE_ROUTER_PLAN.md, 2.6): found
 * the way every route folder's are, then pointed at the react-server
 * bundle the RSC pass built for each, inside its folder's layouts.
 *
 * `loading` is not built for server components: in Next it is a
 * Suspense fallback around the page, and a file route here resolves its
 * data before it renders, so a folder's `loading` is reported rather
 * than silently never shown. */

const toPosix = (path: string) => path.split(sep).join('/');

export type ReactServerRouteConventions = {
	entry: FrameworkConventionEntry | undefined;
	problems: string[];
};

const builtRoute = (
	route: RouteFolderConventions,
	outputs: Record<string, string>
) => {
	const error = route.error ? outputs[route.error] : undefined;
	const notFound = route.notFound ? outputs[route.notFound] : undefined;
	const built: RouteFolderConventions = {
		...(error ? { error } : {}),
		...(notFound ? { notFound } : {})
	};

	return built;
};

export const reactServerRouteConventions = async (
	routeRoot: string | undefined,
	outputs: Record<string, string>
) => {
	const none: ReactServerRouteConventions = {
		entry: undefined,
		problems: []
	};
	if (!routeRoot) return none;
	const { routes } = scanFileRouteRoot({
		dir: routeRoot,
		framework: 'react-server'
	});
	const scanned = await scanRouteFolderConventions('react-server', {
		rootDir: routeRoot,
		routes
	});
	if (!scanned) return none;
	const problems = scanned.loadingFolders.map(
		({ loading }) =>
			`${toPosix(relative(process.cwd(), loading))}: \`loading\` is not built for React Server Components routes yet, so it would never be shown. Put a <Suspense> fallback in the page or its layout instead.`
	);
	const builtRoutes: Record<string, RouteFolderConventions> = {};
	for (const [name, route] of Object.entries(scanned.routes)) {
		const built = builtRoute(route, outputs);
		if (built.error || built.notFound) builtRoutes[name] = built;
	}
	const folders = scanned.folders.flatMap((folder) => {
		const notFound = outputs[folder.notFound];
		const built: FolderNotFound[] = notFound
			? [{ notFound, path: folder.path }]
			: [];

		return built;
	});
	if (Object.keys(builtRoutes).length === 0 && folders.length === 0)
		return { entry: undefined, problems };
	const entry: FrameworkConventionEntry = { folders, routes: builtRoutes };

	return { entry, problems };
};

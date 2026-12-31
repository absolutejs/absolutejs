import { dirname, extname, relative, sep } from 'node:path';
import type { ScannedFileRoute } from './fileRoutes';

const toPosix = (path: string) => path.split(sep).join('/');

export const importSpecifier = (outputDir: string, target: string) => {
	const extension = extname(target);
	// An SFC's extension is part of its module specifier; a `.tsx`/`.jsx`
	// route is imported without one.
	const keepsExtension =
		extension === '.svelte' || extension === '.vue' || extension === '.mdx';
	const withoutExtension = keepsExtension
		? target
		: target.slice(0, target.length - extension.length);
	const path = toPosix(relative(outputDir, withoutExtension));

	return path.startsWith('.') ? path : `./${path}`;
};

/* A named action's address: the route's, with `/_name` after it. */
export const namedActionPath = (path: string, name: string) =>
	`${path === '/' ? '' : path}/_${name}`;

type ModuleId = `module:${string}`;
type PageId = `page:${string}`;
type Source = {
	readonly id: ModuleId;
	readonly source: string;
	/** Only modules actually imported at runtime by the generated file. */
	readonly specifier?: string;
};
type Page = {
	readonly id: PageId;
	readonly framework: ScannedFileRoute['framework'];
	readonly name: string;
	readonly path: string;
	readonly typePath: string;
	readonly catchAll?: string;
	readonly page: ModuleId;
	readonly server?: ModuleId;
	readonly serverOnly: boolean;
	readonly guards: readonly ModuleId[];
	readonly layouts: readonly ModuleId[];
	readonly layoutScopes: readonly string[];
};
type Action = {
	readonly page: PageId;
	readonly path: string;
	readonly server: ModuleId;
	readonly binding: 'action' | `actions.${string}`;
};

export const actionKey = ({ page, server, path, binding }: Action) =>
	JSON.stringify([page, server, path, binding]);

/** Compile-time snapshot. Pages and actions follow their respective plugins'
 * registration orders. Neither implies eligibility for direct dispatch. */
export type FileRouteGraph = {
	readonly schema: 1;
	readonly modules: readonly Source[];
	readonly pages: readonly Page[];
	readonly actions: readonly Action[];
};

export const fileRouteGraph = (
	routes: readonly ScannedFileRoute[],
	root: string,
	output: string
): FileRouteGraph => {
	const directory = dirname(output);
	const sources = new Map<string, Source>();
	const register = (file: string, runtime = true) => {
		const known = sources.get(file);
		if (known && (!runtime || known.specifier)) return known.id;
		const source = toPosix(relative(root, file));
		const id: ModuleId = `module:${source}`;
		sources.set(file, {
			id,
			source,
			...(runtime ? { specifier: importSpecifier(directory, file) } : {})
		});

		return id;
	};
	const actions: Action[] = [];
	const addActions = (
		route: ScannedFileRoute,
		id: PageId,
		server: ModuleId | undefined
	) => {
		if (!server) return;
		if (route.action)
			actions.push({
				binding: 'action',
				page: id,
				path: route.path,
				server
			});
		for (const name of route.actions ?? []) {
			actions.push({
				binding: `actions.${name}`,
				page: id,
				path: namedActionPath(route.path, name),
				server
			});
		}
	};
	const pages = routes.map((route): Page => {
		// Optional segments expand to distinct registrations of one source.
		const id: PageId = `page:${route.name}:${route.path}`;
		const server = route.server ? register(route.server) : undefined;
		addActions(route, id, server);

		return {
			catchAll: route.catchAll,
			framework: route.framework,
			guards: (route.guards ?? []).map((file) => register(file)),
			id,
			layouts: (route.layouts ?? []).map((file) => register(file)),
			layoutScopes: [...(route.layoutScopes ?? [])],
			name: route.name,
			page: register(route.source, route.framework === 'react'),
			path: route.path,
			server,
			serverOnly: route.serverOnly === true,
			typePath: route.typePath ?? route.path
		};
	});

	return {
		actions,
		modules: [...sources.values()].sort(
			(left, right) =>
				Number(left.id > right.id) - Number(left.id < right.id)
		),
		pages,
		schema: 1
	};
};

// The CLI and asset builder can be separate bundles. Bind the snapshot to
// this build result only, without serializing it into public build metadata.
const graphKey = Symbol.for('absolutejs.build.fileRouteGraph');
export const attachFileGraph = <Result extends object>(
	result: Result,
	graph?: FileRouteGraph
) => {
	if (graph) Object.defineProperty(result, graphKey, { value: graph });

	return result;
};

export const fileGraphOf = (result: object) => {
	const graph: FileRouteGraph | undefined = Reflect.get(result, graphKey);

	return graph;
};

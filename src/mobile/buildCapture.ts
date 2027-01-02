import { relative, resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import type { Elysia } from 'elysia';
import type { MobileConfig } from '../../types/build';
import {
	assertAbsoluteMobileRouteIdentities,
	captureAbsoluteMobileRouteGraph,
	type AbsoluteMobileCapturedRoute
} from './buildRelease';
import {
	AbsoluteMobileRequirementsError,
	checkAbsoluteMobileRequirements,
	type AbsoluteMobileRequirement
} from './requirements';
import type {
	AbsoluteMobileMountStatus,
	AbsoluteMobileRouteGraph
} from './routeGraph';
import {
	analyzeAbsoluteMobileRoutes,
	createAbsoluteMobileRouteMetadataPlugin,
	type AbsoluteMobileRouteAnalysis
} from './routeMetadataTransform';

type ServerApp = Pick<Elysia, 'compile' | 'modules' | 'routes'>;

type ServerModule = {
	app?: unknown;
	default?: unknown;
	server?: unknown;
};

/** What a mobile release needs to know about the server. */
export type AbsoluteMobileServerCapture = {
	exportName: string;
	oidc: AbsoluteMobileMountStatus;
	push: AbsoluteMobileMountStatus;
	routes: AbsoluteMobileCapturedRoute[];
};

/** One production build's view of the server source: checked before the build,
 * instrumented into the server bundle, then captured into the release. */
export type AbsoluteMobileBuildCapture = {
	capture: (
		load: () => Promise<unknown>
	) => Promise<AbsoluteMobileServerCapture>;
	createPlugin: () => BunPlugin;
	/** Requirements only the running app can settle. */
	unverified: AbsoluteMobileRequirement[];
};

const OIDC_PATTERN = '/.well-known/openid-configuration';
const PUSH_PATTERNS = ['/auth/push', '/auth/mobile/push'];

const isServerApp = (value: unknown): value is ServerApp =>
	typeof value === 'object' &&
	value !== null &&
	typeof Reflect.get(value, 'compile') === 'function' &&
	Array.isArray(Reflect.get(value, 'routes'));

const isServerModule = (value: unknown): value is ServerModule =>
	typeof value === 'object' && value !== null;

const captureFromSource = (
	graph: AbsoluteMobileRouteGraph,
	exportName: string,
	analysis: AbsoluteMobileRouteAnalysis
): AbsoluteMobileServerCapture => {
	const routes = graph.routes.flatMap((route) => {
		const page = analysis.get(route.file)?.byRouteCall.get(route.span);
		if (!page) return [];
		const { metadata } = page;

		return [
			{
				metadata,
				route: {
					method: route.method,
					pageId: metadata.pageId,
					pattern: route.pattern
				}
			} satisfies AbsoluteMobileCapturedRoute
		];
	});
	assertAbsoluteMobileRouteIdentities(routes);

	return { exportName, oidc: graph.oidc, push: graph.push, routes };
};

const serverExportName = (loaded: ServerModule, app: unknown) => {
	if (loaded.server === app) return 'server';
	if (loaded.app === app) return 'app';

	return 'default';
};

/** Read the same facts from a running server module. */
export const captureAbsoluteMobileServer = async (loaded: unknown) => {
	const module = isServerModule(loaded) ? loaded : {};
	const app = [module.server, module.app, module.default].find(isServerApp);
	if (!app)
		throw new TypeError(
			'Mobile builds require the server entry to export its Elysia app as server, app, or default.'
		);
	const routes = await captureAbsoluteMobileRouteGraph(app);
	const serves = (...patterns: string[]) =>
		app.routes.some(({ path }) => patterns.includes(path))
			? 'mounted'
			: 'missing';

	return {
		exportName: serverExportName(module, app),
		oidc: serves(OIDC_PATTERN),
		push: serves(...PUSH_PATTERNS),
		routes
	} satisfies AbsoluteMobileServerCapture;
};

const unreadableServerError = (
	entry: string,
	graph: AbsoluteMobileRouteGraph,
	cause: unknown
) => {
	const message = cause instanceof Error ? cause.message : String(cause);

	return new TypeError(
		[
			`The mobile build could not list the page routes of ${entry}.`,
			'They could not be read from the source:',
			...graph.unresolved.map(
				({ location, reason }) => `  ${location}: ${reason}`
			),
			`so the build started the server, which failed: ${message}`,
			'Fix either one: register those page routes with literal paths on an app built from `new Elysia()` and mounted unconditionally, which needs nothing at build time, or give the build every environment variable and service the server needs to start.'
		].join('\n'),
		{ cause }
	);
};

/** Check the project before a mobile production build, throwing one error that
 * names every unmet requirement, and prepare the capture of its server. */
export const beginAbsoluteMobileBuild = (options: {
	entry: string;
	mobile: MobileConfig;
	/** The export name the bundle uses, when the bundle re-exports the app. */
	producerExport?: string;
	projectRoot: string;
}): AbsoluteMobileBuildCapture => {
	const projectRoot = resolve(options.projectRoot);
	const entry = resolve(projectRoot, options.entry);
	const { graph, report } = checkAbsoluteMobileRequirements({
		...options,
		entry
	});
	if (!report.ready || !graph)
		throw new AbsoluteMobileRequirementsError(report);
	let analysis: AbsoluteMobileRouteAnalysis | undefined;
	const analyze = () =>
		(analysis ??= analyzeAbsoluteMobileRoutes({ entry, projectRoot }));

	return {
		unverified: report.requirements.filter(
			({ status }) => status === 'unverified'
		),
		capture: async (load) => {
			const exportName = options.producerExport ?? graph.exportName;
			if (graph.complete && exportName)
				return captureFromSource(graph, exportName, analyze());
			let loaded: unknown;
			try {
				loaded = await load();
			} catch (error) {
				throw unreadableServerError(
					relative(projectRoot, entry).replaceAll('\\', '/'),
					graph,
					error
				);
			}

			return captureAbsoluteMobileServer(loaded);
		},
		createPlugin: () =>
			createAbsoluteMobileRouteMetadataPlugin({
				analysis: analyze(),
				entry,
				projectRoot
			})
	};
};

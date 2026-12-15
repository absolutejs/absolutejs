import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import {
	basename,
	dirname,
	extname,
	join,
	relative,
	resolve
} from 'node:path';
import {
	build as bunBuild,
	type BuildArtifact,
	type BunPlugin,
	Glob,
	Transpiler
} from 'bun';
import {
	REACT_SERVER_ACTIONS_MANIFEST_KEY,
	REACT_SERVER_CLIENT_MANIFEST_KEY,
	REACT_SERVER_FORM_STATE_GLOBAL,
	REACT_SERVER_FORM_STATE_KEY,
	REACT_SERVER_FORM_STATE_PAGE_KEY,
	REACT_SERVER_PAGE_MANIFEST_SUFFIX,
	REACT_SERVER_PAYLOAD_GLOBAL,
	REACT_SERVER_RENDERER_MANIFEST_KEY,
	REACT_SERVER_RUNTIME_FILE,
	REACT_SERVER_STYLE_MANIFEST_PREFIX,
	type ReactServerRuntimeFile
} from '../react/serverComponents/constants';
import type { StylePreprocessorConfig } from '../../types/build';
import { logWarn } from '../utils/logger';
import { createStylePreprocessorPlugin } from './stylePreprocessor';
import {
	buildReactServerStyles,
	collectEntryStyles,
	importGraphOf
} from './reactServerStyles';
import {
	fileRoutePageName,
	layoutsFor,
	scanFileRouteRoot,
	type FileRouteRoot
} from './fileRoutes';
import {
	type ActionPluginOptions,
	actionsEntrySource,
	callServerSource,
	scanServerActionModules,
	serverActionRegistrationPlugin,
	serverActionStubPlugin
} from './reactServerActions';
import { normalizePath } from '../utils/normalizePath';
import { toPascal } from '../utils/stringModifiers';
import { validateSafePath } from '../utils/validateSafePath';

/* React Server Components build pass (docs/REACT_SERVER_COMPONENTS_PLAN.md).
 *
 * Three Bun.build passes, run in order because the second and third need the
 * "use client" modules the first one discovers:
 *
 *  1. react-server (target bun, `react-server` condition): one entry per page
 *     in `<reactServerComponentsDirectory>/pages`. A plugin swaps every
 *     "use client" module for client references, so server components and
 *     React itself are bundled in their server build and nothing from a client
 *     component runs here.
 *  2. ssr (target bun, default conditions): every client module plus the
 *     Flight client and react-dom/server, so the HTML render turns the Flight
 *     stream into HTML with the same React copy the client components use.
 *  3. client (target browser): a hydration entry that maps each client module
 *     id to a lazy import() chunk.
 *
 * react-server-dom-webpack is resolved from the application (a peer the app
 * installs at the version of its own react). Its `__webpack_require__` /
 * `__webpack_chunk_load__` hooks are provided by the generated entries. */

type BuildLog = BuildMessage | ResolveMessage;

type ClientModule = {
	exports: string[];
	id: string;
	path: string;
};

export type ReactServerBuildResult = {
	/** Each route folder `error` and `not-found` built, by source path:
	 *  the react-server bundle it became. */
	conventionOutputs: Record<string, string>;
	logs: BuildLog[];
	manifest: Record<string, string>;
	outputPaths: string[];
	/** Every stylesheet a page, route or client component imports. */
	styleSources: string[];
	success: boolean;
};

type ReactServerBuildOptions = {
	buildPath: string;
	directory: string;
	isDev: boolean;
	projectRoot: string;
	/** The RSC route folder (`<directory>/routes`) when file routes are
	 *  on: each route there becomes a page entry of its own. */
	routeRoot?: string;
	/** The app's style pipeline (preprocessors, PostCSS, prefixing), the
	 *  same one classic pages' stylesheets go through. */
	styleTransformConfig?: StylePreprocessorConfig;
};

const PAGE_PATTERN = '*.{tsx,jsx,ts,js}';
const SOURCE_FILTER = /\.[cm]?[jt]sx?$/;
const USE_CLIENT_PATTERN =
	/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use client\1/;
const MANIFEST_NAMESPACE = 'absolute-react-server';
const MANIFEST_SPECIFIER = 'absolute-react-server:client-manifest';
const MODULE_ID_LENGTH = 16;

const loaderFor = (path: string) => {
	const extension = extname(path);
	if (extension === '.tsx') return 'tsx';
	if (extension === '.ts' || extension === '.mts' || extension === '.cts')
		return 'ts';
	if (extension === '.jsx') return 'jsx';

	return 'js';
};

export const clientModuleId = (projectRoot: string, path: string) =>
	createHash('sha256')
		.update(relative(projectRoot, path).replace(/\\/g, '/'))
		.digest('hex')
		.slice(0, MODULE_ID_LENGTH);
export const isClientModuleSource = (source: string) =>
	USE_CLIENT_PATTERN.test(source);

const scanExportNames = (path: string, source: string) => {
	const transpiler = new Transpiler({ loader: loaderFor(path) });

	return transpiler.scan(source).exports;
};

/* `flightServer` is react-server-dom-webpack/server.edge resolved from the
 * application: the replacement source is loaded at the client module's own
 * path, and a "use client" module inside a package (this framework's Link)
 * cannot necessarily see the app's react-server-dom-webpack from there. */
const clientReferenceSource = (module: ClientModule, flightServer: string) => {
	const lines = [
		`import { registerClientReference } from ${JSON.stringify(flightServer)};`,
		`import { clientManifest } from ${JSON.stringify(MANIFEST_SPECIFIER)};`,
		`const id = ${JSON.stringify(module.id)};`,
		`clientManifest[id] = { chunks: [id, id], id, name: '' };`,
		`const reference = (name) => registerClientReference(() => { throw new Error('Client component ' + name + ' cannot be called on the server.'); }, id, name);`
	];
	for (const name of module.exports) {
		lines.push(
			name === 'default'
				? `export default reference('default');`
				: `export const ${name} = reference(${JSON.stringify(name)});`
		);
	}

	return `${lines.join('\n')}\n`;
};

const REACT_COMPONENTS_SPECIFIER = /^@absolutejs\/absolute\/react\/components$/;

/* `@absolutejs/absolute/react/components` imported from a server component
 * gets its server entry (dist/react/components/server/index.js, next to the
 * regular one): the regular entry also defines Link's context at module
 * scope, and React's react-server build has no createContext. The server
 * entry renders the slots on the server and takes Link from a "use client"
 * file, which the onLoad hook below turns into a client reference. Done
 * here rather than as a `react-server` export condition, which would have to
 * precede `import` in package.json's key-sorted exports. Undefined (default
 * resolution) for a package version without the server entry. */
const resolveReactComponentsServerEntry = (importer: string) => {
	try {
		const regularEntry = Bun.resolveSync(
			'@absolutejs/absolute/react/components',
			dirname(importer)
		);
		const serverEntry = join(dirname(regularEntry), 'server', 'index.js');

		return existsSync(serverEntry) ? serverEntry : undefined;
	} catch {
		return undefined;
	}
};

const createClientReferencePlugin = (
	projectRoot: string,
	clientModules: Map<string, ClientModule>
) => {
	const flightServer = Bun.resolveSync(
		'react-server-dom-webpack/server.edge',
		projectRoot
	);
	const plugin: BunPlugin = {
		name: 'absolute-react-server-client-references',
		setup(builder) {
			builder.onResolve(
				{ filter: /^absolute-react-server:/ },
				(args) => ({
					namespace: MANIFEST_NAMESPACE,
					path: args.path
				})
			);
			builder.onLoad(
				{ filter: /.*/, namespace: MANIFEST_NAMESPACE },
				() => ({
					contents: 'export const clientManifest = {};\n',
					loader: 'js'
				})
			);
			builder.onResolve(
				{ filter: REACT_COMPONENTS_SPECIFIER },
				(args) => {
					const path = resolveReactComponentsServerEntry(
						args.importer
					);

					return path ? { path } : undefined;
				}
			);
			builder.onLoad({ filter: SOURCE_FILTER }, (args) => {
				const source = readFileSync(args.path, 'utf8');
				const loader = loaderFor(args.path);
				if (!isClientModuleSource(source)) {
					return { contents: source, loader };
				}
				const module: ClientModule = {
					exports: scanExportNames(args.path, source),
					id: clientModuleId(projectRoot, args.path),
					path: args.path
				};
				clientModules.set(module.id, module);

				return {
					contents: clientReferenceSource(module, flightServer),
					loader: 'js'
				};
			});
		}
	};

	return plugin;
};

const ALS_SETUP_SOURCE = `import { AsyncLocalStorage } from 'node:async_hooks';
// The Flight server's edge build looks for a global AsyncLocalStorage to
// keep per-request state (cache(), hints) across awaits.
if (typeof globalThis.AsyncLocalStorage !== 'function') {
	globalThis.AsyncLocalStorage = AsyncLocalStorage;
}
`;

/* The page component is the export named after the file (`Home` for
 * pages/Home.tsx), the same convention as React pages, or else the default
 * export. */
const resolvePageExport = (pagePath: string, pascalName: string) => {
	const exports = scanExportNames(pagePath, readFileSync(pagePath, 'utf8'));
	if (exports.includes(pascalName)) return pascalName;
	if (exports.includes('default')) return 'default';
	throw new Error(
		`React Server Components page ${pagePath} must export a component named ${pascalName} (or a default export).`
	);
};

const pageEntrySource = (pagePath: string, exportName: string) =>
	`import '../asyncLocalStorage';
export { ${exportName} as Page } from ${JSON.stringify(pagePath)};
export { renderToReadableStream } from 'react-server-dom-webpack/server.edge';
export { createElement } from 'react';
export { clientManifest } from ${JSON.stringify(MANIFEST_SPECIFIER)};
// A development Flight server: the page handler moves its debug info to a
// separate stream that stays on the server.
export const developmentFlight = process.env.NODE_ENV !== 'production';
`;

const defaultExportOf = (path: string, what: string) => {
	if (scanExportNames(path, readFileSync(path, 'utf8')).includes('default'))
		return path;
	throw new Error(
		`${what} ${path} must default-export its component, as a Next App Router page or layout does.`
	);
};

/* A file route's entry: its page inside its layouts, outermost first,
 * composed here, on the server, so a layout is a server component like
 * the page. Each layout gets `params` beside `children`, as in Next; the
 * page gets every prop the route passes. A convention (`error`,
 * `not-found`) is the same shape, inside its own folder's layouts, and
 * may be rendered with no params at all. */
const routeEntrySource = (pagePath: string, layouts: readonly string[]) => {
	// Layouts first, outermost first, then the page: the order their
	// stylesheets are linked in, so a root layout's globals come before a
	// page's own rules, as in Next.
	const imports = [
		...layouts.map(
			(layout, index) =>
				`import Layout${index} from ${JSON.stringify(defaultExportOf(layout, 'Layout'))};`
		),
		`import RoutePage from ${JSON.stringify(defaultExportOf(pagePath, 'Route page'))};`
	];
	const tree = layouts.reduceRight(
		(inner, _layout, index) =>
			`createElement(Layout${index}, { params }, ${inner})`,
		'createElement(RoutePage, props)'
	);

	return `import '../asyncLocalStorage';
import { createElement } from 'react';
${imports.join('\n')}
const noParams = Object.assign(Promise.resolve({}), {});
export const Page = (props) => {
	const params = props.params ?? noParams;

	return ${tree};
};
export { createElement };
export { renderToReadableStream } from 'react-server-dom-webpack/server.edge';
export { clientManifest } from ${JSON.stringify(MANIFEST_SPECIFIER)};
export const developmentFlight = process.env.NODE_ENV !== 'production';
`;
};

type RouteEntry = { layouts: string[]; name: string; source: string };

const CONVENTION_PATTERN = '**/{error,not-found}.{tsx,jsx}';

const isPrivatePath = (relativePath: string) =>
	relativePath
		.split('/')
		.some((segment) => segment.startsWith('_') || segment.startsWith('.'));

/* The pages the route folder holds, and its `error` and `not-found`
 * files, each with the layouts it renders inside. */
const routeEntriesOf = (routeRoot: string | undefined) => {
	const none: RouteEntry[] = [];
	if (!routeRoot || !existsSync(routeRoot))
		return { conventions: none, routes: none };
	const root: FileRouteRoot = { dir: routeRoot, framework: 'react-server' };
	const byName = new Map<string, RouteEntry>();
	for (const route of scanFileRouteRoot(root).routes)
		byName.set(route.name, {
			layouts: route.layouts ?? [],
			name: route.name,
			source: route.source
		});
	const conventions = [
		...new Glob(CONVENTION_PATTERN).scanSync({ cwd: routeRoot })
	]
		.map((file) => file.replace(/\\/g, '/'))
		.filter((file) => !isPrivatePath(file))
		.sort()
		.map((file): RouteEntry => ({
			layouts: layoutsFor(root, file),
			name: fileRoutePageName('react-server', file),
			source: join(routeRoot, file)
		}));

	return { conventions, routes: [...byName.values()] };
};

/* The one place both the server render and the browser read a page's
 * Flight root: the page itself, or, after a form posted without
 * JavaScript, the page and the action's form state (actionEndpoint.ts). */
const formStateSource = () =>
	`const PAGE = ${JSON.stringify(REACT_SERVER_FORM_STATE_PAGE_KEY)};
const FORM_STATE = ${JSON.stringify(REACT_SERVER_FORM_STATE_KEY)};

const carriesFormState = (model) =>
	typeof model === 'object' && model !== null && Object.hasOwn(model, FORM_STATE);

export const pageOf = (model) => (carriesFormState(model) ? model[PAGE] : model);
export const formStateOf = (model) =>
	carriesFormState(model) ? model[FORM_STATE] : null;
`;

const ssrEntrySource = (modules: ClientModule[]) => {
	const imports = modules.map(
		(module, index) =>
			`import * as module${index} from ${JSON.stringify(module.path)};`
	);
	const entries = modules.map(
		(module, index) => `\t${JSON.stringify(module.id)}: module${index}`
	);

	return `${imports.join('\n')}
import { createFromReadableStream } from 'react-server-dom-webpack/client.edge';
import { renderToReadableStream } from 'react-dom/server';
import { createElement, use } from 'react';
import { formStateOf, pageOf } from './ReactServerFormState';

const modules = {
${entries.join(',\n')}
};
const registry = (globalThis.__absoluteReactServerModules ??= {});
Object.assign(registry, modules);
globalThis.__webpack_require__ = (id) => globalThis.__absoluteReactServerModules[id];
globalThis.__webpack_chunk_load__ = () => Promise.resolve();

const moduleMap = {};
for (const id of Object.keys(modules)) {
	moduleMap[id] = { '*': { chunks: [], id, name: '*' } };
}

// \`debug\`: a development Flight server's debug channel. It is read here,
// on the server, so server-rendered errors keep their server component
// owners; the browser's copy of the payload carries none of it.
// \`withFormState\`: the root carries the form state of an action a form
// posted without JavaScript, which React needs before it renders.
export const renderHtml = async (flight, options, debug) => {
	const { withFormState, ...htmlOptions } = options;
	const root = createFromReadableStream(flight, {
		...(debug ? { debugChannel: { readable: debug } } : {}),
		serverConsumerManifest: {
			moduleLoading: null,
			moduleMap,
			serverModuleMap: null
		}
	});
	const Root = () => pageOf(use(root));
	const formState = withFormState ? formStateOf(await root) : null;

	return renderToReadableStream(
		createElement(Root),
		formState ? { ...htmlOptions, formState } : htmlOptions
	);
};

// A fragment (a SuspenseSlot's resolved content) rendered to an HTML string.
export const renderStaticHtml = async (flight) => {
	const root = createFromReadableStream(flight, {
		serverConsumerManifest: {
			moduleLoading: null,
			moduleMap,
			serverModuleMap: null
		}
	});
	const Root = () => use(root);
	const stream = await renderToReadableStream(createElement(Root));
	await stream.allReady;

	return new Response(stream).text();
};
`;
};

/* Imported before the Flight client: its browser build reads
 * `__webpack_require__.u` while the module initialises. Each client module
 * id is its own "chunk", loaded with a lazy import(). */
const clientRuntimeSource = (modules: ClientModule[]) => {
	const loaders = modules.map(
		(module) =>
			`\t${JSON.stringify(module.id)}: () => import(${JSON.stringify(module.path)})`
	);

	return `const loaders = {
${loaders.join(',\n')}
};
const loaded = {};
const webpackRequire = (id) => loaded[id];
webpackRequire.u = (id) => id;
globalThis.__webpack_require__ = webpackRequire;
// Dev builds of the Flight client name each chunk's script for debug info.
globalThis.__webpack_get_script_filename__ = (id) => id;
globalThis.__webpack_chunk_load__ = (id) => {
	const load = loaders[id];
	if (!load) return Promise.reject(new Error('Unknown client module ' + id));

	return load().then((module) => {
		loaded[id] = module;
	});
};
`;
};

const clientEntrySource = () =>
	`import './ReactServerClientRuntime';
import { callServer } from './ReactServerCallServer';
import { createFromReadableStream } from 'react-server-dom-webpack/client.browser';
import { hydrateRoot } from 'react-dom/client';
import { createElement, use, useEffect } from 'react';
import { formStateOf, pageOf } from './ReactServerFormState';

const encoder = new TextEncoder();
const stream = new ReadableStream({
	start(controller) {
		const queue = (self.${REACT_SERVER_PAYLOAD_GLOBAL} ??= []);
		for (const chunk of queue) controller.enqueue(encoder.encode(chunk));
		queue.length = 0;
		queue.push = (chunk) => {
			controller.enqueue(encoder.encode(chunk));

			return 0;
		};
		const close = () => controller.close();
		if (document.readyState === 'loading') {
			document.addEventListener('DOMContentLoaded', close, { once: true });
		} else {
			close();
		}
	}
});
// \`callServer\`: how a server action passed down as a prop reaches the
// server when a client component calls it.
const root = createFromReadableStream(stream, { callServer });
// The page's inline bootstrap holds streamed slot content back
// (__ABS_SLOT_HYDRATION_PENDING__) so hydration compares against the HTML the
// server rendered: a slot whose fallback is a React node would otherwise
// mismatch, and React's client re-render would drop every patched slot.
const releaseStreamingSlots = () => {
	self.__ABS_SLOT_HYDRATION_PENDING__ = false;
	if (typeof self.__ABS_SLOT_FLUSH__ === 'function') self.__ABS_SLOT_FLUSH__();
};
const Root = () => {
	useEffect(() => {
		setTimeout(releaseStreamingSlots, 0);
	}, []);

	return pageOf(use(root));
};
// After a form posted without JavaScript, React needs the action's form
// state to hydrate the page it rendered with it.
if (self.${REACT_SERVER_FORM_STATE_GLOBAL}) {
	root.then((model) =>
		hydrateRoot(document, createElement(Root), {
			formState: formStateOf(model)
		})
	);
} else {
	hydrateRoot(document, createElement(Root));
}
`;

const findOutput = (outputs: BuildArtifact[], name: string) =>
	outputs.find(
		(artifact) =>
			artifact.kind === 'entry-point' &&
			basename(artifact.path).startsWith(`${name}.`)
	);

const toWebPath = (buildPath: string, path: string) =>
	`/${relative(buildPath, path).replace(/\\/g, '/')}`;

/* The floor from decision 1 of `docs/REACT_SERVER_COMPONENTS_PLAN.md`:
 * 19.0.0–19.2.0 carry the Flight RCE (CVE-2025-55182) and 19.2.1–19.2.2
 * the follow-up DoS and source-exposure fixes, so a server-components
 * build needs 19.2.3 or newer.
 *
 * Checked at build time rather than left to the peer range, because a
 * peer range warns once at install and is then forgotten — and this is
 * the build that produces the Flight payload a browser runs.
 *
 * Narrower than the plan in one way, deliberately: the plan also accepts a
 * patched 19.0.x or 19.1.x line, whose patch numbers it does not record,
 * so this recognises only >=19.2.3 and the message says so. */
export const FLIGHT_MINIMUM_VERSION = '19.2.3';

const flightPackageVersion = (projectRoot: string) => {
	const manifestPath = Bun.resolveSync(
		'react-server-dom-webpack/package.json',
		projectRoot
	);
	const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
	if (typeof parsed !== 'object' || parsed === null) return undefined;
	const { version } =
		Reflect.get(parsed, 'version') === undefined
			? { version: undefined }
			: { version: Reflect.get(parsed, 'version') };

	return typeof version === 'string' ? version : undefined;
};

/** Why this pair of versions may not be built against, or undefined when
 *  they may. A version that could not be read is not blocked: a workspace
 *  link should not fail a build the installed code is fine for, and the
 *  caller warns instead. */
export const flightVersionProblem = (
	version: string | undefined,
	reactVersion?: string | undefined
) => {
	if (version === undefined) return undefined;
	const upgrade = `\`bun add react@^${FLIGHT_MINIMUM_VERSION} react-dom@^${FLIGHT_MINIMUM_VERSION} react-server-dom-webpack@^${FLIGHT_MINIMUM_VERSION}\``;
	if (!Bun.semver.satisfies(version, `>=${FLIGHT_MINIMUM_VERSION}`))
		return `react-server-dom-webpack ${version} carries a known Flight vulnerability (CVE-2025-55182 below 19.2.1, DoS and source exposure below ${FLIGHT_MINIMUM_VERSION}) and a React Server Components build would ship it. Upgrade react, react-dom and the Flight runtime together: ${upgrade}. A patched 19.0.x or 19.1.x line also carries the fixes; this check recognises only ${FLIGHT_MINIMUM_VERSION} and above.`;
	if (reactVersion !== undefined && reactVersion !== version)
		return `react-server-dom-webpack ${version} does not match react ${reactVersion}. The Flight runtime and the renderer are released together and are not compatible across versions: ${upgrade}.`;

	return undefined;
};

const packageVersion = (specifier: string, projectRoot: string) => {
	const manifestPath = Bun.resolveSync(specifier, projectRoot);
	const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
	if (typeof parsed !== 'object' || parsed === null) return undefined;
	const version: unknown = Reflect.get(parsed, 'version');

	return typeof version === 'string' ? version : undefined;
};

const reactVersion = (projectRoot: string) => {
	try {
		return packageVersion('react/package.json', projectRoot);
	} catch {
		return undefined;
	}
};

const assertFlightPackage = (projectRoot: string) => {
	let version: string | undefined;
	try {
		version = flightPackageVersion(projectRoot);
	} catch {
		throw new Error(
			'reactServerComponentsDirectory is set but react-server-dom-webpack is not installed. ' +
				'Add it at the same version as react (for example `bun add react-server-dom-webpack@<your react version>`).'
		);
	}
	const problem = flightVersionProblem(version, reactVersion(projectRoot));
	if (problem) throw new Error(problem);
	if (version === undefined)
		console.warn(
			`[absolutejs] could not read react-server-dom-webpack's version, so the ${FLIGHT_MINIMUM_VERSION} floor for a React Server Components build was not checked.`
		);
};

const emptyResult = (): ReactServerBuildResult => ({
	conventionOutputs: {},
	logs: [],
	manifest: {},
	outputPaths: [],
	styleSources: [],
	success: true
});

/* The stylesheets the last successful build linked. One may live outside
 * the RSC directory (a shared `styles/globals.css`), and an edit to it
 * has to rebuild the pass too. */
let lastStyleSources = new Set<string>();

/** Whether the last React Server Components build linked this file. */
export const isReactServerStyleSource = (path: string) =>
	lastStyleSources.has(normalizePath(resolve(path)));

/** The manifest key of a linked stylesheet asset. Never passed to
 *  `asset()`: the key is there so the dev server serves the file and its
 *  stale-asset cleanup keeps it. */
export const reactServerStyleManifestKey = (
	projectRoot: string,
	source: string
) =>
	`${REACT_SERVER_STYLE_MANIFEST_PREFIX}${relative(projectRoot, source).replace(/\\/g, '/')}`;

const writeGeneratedFile = (path: string, contents: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);

	return path;
};

const pageEntryName = (pagePath: string) =>
	toPascal(basename(pagePath, extname(pagePath)));

const endsWithPageSuffix = (name: string) =>
	name.length > REACT_SERVER_PAGE_MANIFEST_SUFFIX.length &&
	name.endsWith(REACT_SERVER_PAGE_MANIFEST_SUFFIX);

/* Manifest keys for each RSC page: `<Page>RSC`, without doubling the suffix
 * when the file name already ends in it (pages/HomeRSC.tsx → `HomeRSC`).
 * Such a page also keeps the doubled key (`HomeRSCRSC`) it had before
 * this release as a deprecated alias. When pages/Home.tsx exists too, it
 * owns `HomeRSC` (its key has not changed) and HomeRSC.tsx keeps only the
 * doubled key. */
const pageManifestKeys = (name: string, names: Set<string>) => {
	const doubled = `${name}${REACT_SERVER_PAGE_MANIFEST_SUFFIX}`;
	if (!endsWithPageSuffix(name)) return { keys: [doubled] };
	const base = name.slice(0, -REACT_SERVER_PAGE_MANIFEST_SUFFIX.length);
	if (!names.has(base)) return { keys: [name, doubled] };

	return {
		collision: `React Server Components pages ${base} and ${name} both map to the manifest key "${name}"; ${base} keeps it and ${name} is only reachable as "${doubled}". Rename one of them.`,
		keys: [doubled]
	};
};

export const buildReactServerComponents = async ({
	buildPath,
	directory,
	isDev,
	projectRoot,
	routeRoot,
	styleTransformConfig
}: ReactServerBuildOptions) => {
	const pagesDir = join(directory, 'pages');
	const pages = existsSync(pagesDir)
		? [
				...new Glob(PAGE_PATTERN).scanSync({
					absolute: true,
					cwd: pagesDir
				})
			].sort()
		: [];
	const routeEntries = routeEntriesOf(routeRoot);
	const routeLike = [...routeEntries.routes, ...routeEntries.conventions];
	if (pages.length === 0 && routeLike.length === 0) return emptyResult();
	assertFlightPackage(projectRoot);
	// Every 'use server' module, found before the build: they all have to
	// be in the react-server build the pages are in (reactServerActions.ts).
	const actionModules = scanServerActionModules(directory, projectRoot);
	const actionPluginOptions: ActionPluginOptions = {
		directory,
		modules: actionModules
	};

	const generatedDir = join(
		projectRoot,
		'.absolutejs',
		'generated',
		'react-server'
	);
	writeGeneratedFile(
		join(generatedDir, 'asyncLocalStorage.ts'),
		ALS_SETUP_SOURCE
	);
	const pageEntries = pages.map((pagePath) => {
		const name = pageEntryName(pagePath);

		return {
			entry: writeGeneratedFile(
				join(generatedDir, 'pages', `${name}.ts`),
				pageEntrySource(pagePath, resolvePageExport(pagePath, name))
			),
			name
		};
	});
	const routeEntryFiles = routeLike.map((route) => ({
		entry: writeGeneratedFile(
			join(generatedDir, 'routes', `${route.name}.ts`),
			routeEntrySource(route.source, route.layouts)
		),
		name: route.name
	}));
	const sharedDefine: Record<string, string> = {
		'process.env.NODE_ENV': JSON.stringify(
			isDev ? 'development' : 'production'
		)
	};
	// Server stacks point at sources. The map also gives Bun a real trailing
	// sourceMappingURL: the Flight client's dev build has the text
	// "//# sourceMappingURL=" at a line start inside a template literal,
	// which Bun otherwise tries (and fails) to decode.
	const serverSourcemap = isDev ? 'inline' : 'linked';
	// Stylesheets load through the app's style pipeline in every pass, so
	// a CSS module (or a preprocessed one) has the same class names in the
	// server render, the HTML and the browser.
	const stylePlugin = createStylePreprocessorPlugin(styleTransformConfig);

	const clientModules = new Map<string, ClientModule>();
	const actionsEntry =
		actionModules.size === 0
			? undefined
			: writeGeneratedFile(
					join(
						generatedDir,
						`${REACT_SERVER_ACTIONS_MANIFEST_KEY}.ts`
					),
					actionsEntrySource(
						[...actionModules.values()],
						MANIFEST_SPECIFIER
					)
				);
	const serverResult = await bunBuild({
		conditions: ['react-server'],
		define: sharedDefine,
		entrypoints: [
			...pageEntries.map((page) => page.entry),
			...routeEntryFiles.map((route) => route.entry),
			...(actionsEntry ? [actionsEntry] : [])
		],
		format: 'esm',
		metafile: true,
		naming: '[name].[hash].[ext]',
		outdir: join(buildPath, 'react', 'server', 'rsc'),
		// The action plugin first: the client-reference plugin answers for
		// every source file, and the first answer wins.
		plugins: [
			serverActionRegistrationPlugin({
				...actionPluginOptions,
				flightServer: Bun.resolveSync(
					'react-server-dom-webpack/server.edge',
					projectRoot
				)
			}),
			createClientReferencePlugin(projectRoot, clientModules),
			stylePlugin
		],
		root: generatedDir,
		sourcemap: serverSourcemap,
		splitting: true,
		target: 'bun',
		throw: false
	});
	if (!serverResult.success) {
		return { ...emptyResult(), logs: serverResult.logs, success: false };
	}

	const modules = [...clientModules.values()].sort((left, right) =>
		left.id.localeCompare(right.id)
	);
	writeGeneratedFile(
		join(generatedDir, 'ReactServerFormState.ts'),
		formStateSource()
	);
	const ssrEntry = writeGeneratedFile(
		join(generatedDir, 'ReactServerRenderer.ts'),
		ssrEntrySource(modules)
	);
	writeGeneratedFile(
		join(generatedDir, 'ReactServerClientRuntime.ts'),
		clientRuntimeSource(modules)
	);
	const callServerModule = writeGeneratedFile(
		join(generatedDir, 'ReactServerCallServer.ts'),
		callServerSource()
	);
	const clientEntry = writeGeneratedFile(
		join(generatedDir, 'ReactServerClient.ts'),
		clientEntrySource()
	);
	const [ssrResult, clientResult] = await Promise.all([
		bunBuild({
			define: sharedDefine,
			entrypoints: [ssrEntry],
			format: 'esm',
			metafile: true,
			naming: '[name].[hash].[ext]',
			outdir: join(buildPath, 'react', 'server', 'ssr'),
			plugins: [
				serverActionStubPlugin({
					...actionPluginOptions,
					callServer: { kind: 'server' },
					flightClient: Bun.resolveSync(
						'react-server-dom-webpack/client.edge',
						projectRoot
					)
				}),
				stylePlugin
			],
			root: generatedDir,
			sourcemap: serverSourcemap,
			target: 'bun',
			throw: false
		}),
		bunBuild({
			define: sharedDefine,
			entrypoints: [clientEntry],
			format: 'esm',
			minify: !isDev,
			naming: {
				chunk: 'chunk-[hash].[ext]',
				entry: '[name].[hash].[ext]'
			},
			outdir: join(buildPath, 'react', 'rsc'),
			plugins: [
				serverActionStubPlugin({
					...actionPluginOptions,
					callServer: { kind: 'browser', module: callServerModule },
					flightClient: Bun.resolveSync(
						'react-server-dom-webpack/client.browser',
						projectRoot
					)
				}),
				stylePlugin
			],
			root: generatedDir,
			splitting: true,
			target: 'browser',
			throw: false
		})
	]);
	const logs = [
		...serverResult.logs,
		...ssrResult.logs,
		...clientResult.logs
	];
	if (!ssrResult.success || !clientResult.success) {
		return { ...emptyResult(), logs, success: false };
	}

	const ssrOutput = findOutput(ssrResult.outputs, 'ReactServerRenderer');
	const clientOutput = findOutput(clientResult.outputs, 'ReactServerClient');
	if (!ssrOutput || !clientOutput) {
		throw new Error('React Server Components build produced no entry.');
	}
	const clientUrl = toWebPath(buildPath, clientOutput.path);
	const rscOutputDir = join(buildPath, 'react', 'server', 'rsc');

	// The stylesheets each page and route imports, through its server
	// components and its client components (reactServerStyles.ts).
	const serverGraph = importGraphOf(serverResult.metafile?.inputs);
	const clientGraph = importGraphOf(ssrResult.metafile?.inputs);
	const clientModulePaths = new Set(
		modules.map((module) => resolve(module.path))
	);
	const entryStyles = new Map(
		[...pageEntries, ...routeEntryFiles].map((entry) => [
			entry.name,
			collectEntryStyles(
				resolve(entry.entry),
				serverGraph,
				clientGraph,
				clientModulePaths
			)
		])
	);
	const styleSources = [...new Set([...entryStyles.values()].flat())];
	const styleResult = await buildReactServerStyles({
		buildPath,
		generatedDir,
		isDev,
		plugin: stylePlugin,
		projectRoot,
		sources: styleSources
	});
	if (!styleResult.success) {
		return {
			...emptyResult(),
			logs: [...logs, ...styleResult.logs],
			success: false
		};
	}
	// The passes' own CSS bundles (one per entry, shared stylesheets
	// repeated) are never served: the assets above are.
	const passOutputs = [
		...serverResult.outputs,
		...ssrResult.outputs,
		...clientResult.outputs
	].filter((artifact) => {
		if (extname(artifact.path) !== '.css') return true;
		rmSync(artifact.path, { force: true });

		return false;
	});

	// The renderer is listed too (by disk path) so the dev asset cleanup,
	// which keeps only hashed files the manifest names, leaves it alone.
	// Each stylesheet asset is listed for the same reason, and so the dev
	// server serves it.
	const manifest: Record<string, string> = {
		[REACT_SERVER_CLIENT_MANIFEST_KEY]: clientUrl,
		[REACT_SERVER_RENDERER_MANIFEST_KEY]: resolve(ssrOutput.path)
	};
	for (const [source, asset] of styleResult.assets)
		manifest[reactServerStyleManifestKey(projectRoot, source)] = asset.url;
	// By page bundle file name: the stylesheet URLs it links, in order.
	const pageStyles: Record<string, string[]> = {};
	const recordStyles = (name: string, output: BuildArtifact) => {
		const urls = (entryStyles.get(name) ?? [])
			.map((source) => styleResult.assets.get(source)?.url)
			.filter((url): url is string => url !== undefined);
		if (urls.length > 0) pageStyles[basename(output.path)] = urls;
	};
	const pageKeys = reactServerPageManifestKeys(
		pageEntries.map((page) => page.name)
	);
	for (const collision of pageKeys.collisions) logWarn(collision);
	for (const page of pageEntries) {
		const output = findOutput(serverResult.outputs, page.name);
		if (!output) continue;
		recordStyles(page.name, output);
		for (const key of pageKeys.keys.get(page.name) ?? [])
			manifest[key] = resolve(output.path);
	}
	// A route's key is its page name plus the suffix: route names end
	// in a lowercase hash, so none can already end in it.
	const conventionOutputs: Record<string, string> = {};
	const conventionSources = new Map(
		routeEntries.conventions.map((entry) => [entry.name, entry.source])
	);
	for (const route of routeEntryFiles) {
		const output = findOutput(serverResult.outputs, route.name);
		if (!output) continue;
		recordStyles(route.name, output);
		manifest[`${route.name}${REACT_SERVER_PAGE_MANIFEST_SUFFIX}`] = resolve(
			output.path
		);
		const conventionSource = conventionSources.get(route.name);
		if (conventionSource)
			conventionOutputs[conventionSource] = resolve(output.path);
	}
	const actionsOutput = findOutput(
		serverResult.outputs,
		REACT_SERVER_ACTIONS_MANIFEST_KEY
	);
	if (actionsOutput)
		manifest[REACT_SERVER_ACTIONS_MANIFEST_KEY] = resolve(
			actionsOutput.path
		);
	const runtime: ReactServerRuntimeFile = {
		client: clientUrl,
		ssr: relative(rscOutputDir, ssrOutput.path).replace(/\\/g, '/'),
		styles: pageStyles
	};
	const runtimeFile = writeGeneratedFile(
		join(rscOutputDir, REACT_SERVER_RUNTIME_FILE),
		JSON.stringify(runtime)
	);
	lastStyleSources = new Set(styleSources.map(normalizePath));

	const result: ReactServerBuildResult = {
		conventionOutputs,
		logs: [...logs, ...styleResult.logs],
		manifest,
		outputPaths: [
			...passOutputs.map((artifact) => artifact.path),
			...styleResult.outputPaths,
			runtimeFile
		],
		styleSources,
		success: true
	};

	return result;
};

type ReactServerPassOptions = Omit<ReactServerBuildOptions, 'directory'> & {
	directory: string | undefined;
	incrementalFiles: string[] | undefined;
};

/* build()'s entry point: nothing when the directory is not configured, and
 * an incremental (HMR) build only re-runs the pass for a file inside it or
 * a stylesheet it links. */
export const buildReactServerComponentsPass = async ({
	directory,
	incrementalFiles,
	...options
}: ReactServerPassOptions) => {
	if (!directory) return undefined;
	const absoluteDirectory = validateSafePath(directory, options.projectRoot);
	const directoryPrefix = `${normalizePath(absoluteDirectory)}/`;
	const touchesDirectory =
		!incrementalFiles ||
		incrementalFiles.length === 0 ||
		incrementalFiles.some(
			(file) =>
				normalizePath(resolve(file)).startsWith(directoryPrefix) ||
				isReactServerStyleSource(file)
		);
	if (!touchesDirectory) return undefined;

	return buildReactServerComponents({
		...options,
		directory: absoluteDirectory
	});
};

export const reactServerPageManifestKeys = (pageNames: string[]) => {
	const names = new Set(pageNames);
	const keys = new Map<string, string[]>();
	const collisions: string[] = [];
	for (const name of pageNames) {
		const page = pageManifestKeys(name, names);
		keys.set(name, page.keys);
		if (page.collision) collisions.push(page.collision);
	}

	return { collisions, keys };
};

import {
	actionKey,
	fileRouteGraph,
	importSpecifier,
	namedActionPath
} from './fileRouteGraph';
import { namedActionsOf } from './pageActionNames';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep
} from 'node:path';
import { Glob } from 'bun';
import type { BuildConfig } from '../../types/build';
import type {
	FileRouteFramework,
	FileRoutesConfig
} from '../../types/fileRoutes';

/* File-system routing, build side (see docs/FILE_ROUTER_PLAN.md).
 *
 * Route files live under `<frameworkDirectory>/<directory>/` (default
 * `routes`). Each one is a page with a flat, unique page name derived from
 * its path (`RouteBlogSlug<hash>`), so the rest of the build — index
 * generation, Svelte compilation, the manifest, on-demand dev builds — treats
 * it like a page in `pages/`. This module scans the route folders, maps
 * paths to Elysia routes, and writes the route module the server imports. */

export type FileRouteRoot = {
	dir: string;
	framework: FileRouteFramework;
};

export type ScannedFileRoute = {
	framework: FileRouteFramework;
	/** Flat page name: the manifest holds `<name>Index`, `<name>`, … */
	name: string;
	/** Elysia path, e.g. `/blog/:slug`. */
	path: string;
	/** Route file, absolute. */
	source: string;
	/** The name a `[...catchAll]` segment declared; the runtime copies
	 *  Elysia's `*` param onto it. */
	catchAll?: string;
	/** `layout.server.ts` modules guarding this route, outermost first. */
	guards?: string[];
	/** `layout.<ext>` files wrapping this route, outermost first. */
	layouts?: string[];
	/** The URL each of `layouts` wraps (`/`, `/blog`), in the same order:
	 *  what a layout's islands derive their `persist` key from. */
	layoutScopes?: string[];
	/** Whether the server module exports `client = 'none'`: the page is
	 *  rendered on the server only, and its client bundle is not built. */
	serverOnly?: true;
	/** Whether the server module exports `action`: a form action the
	 *  generated module registers as `POST` on this route's path. */
	action?: true;
	/** The names of the server module's named actions (`export const
	 *  actions = { publish }`), each registered as `POST` on this
	 *  route's path with `/_name` after it. */
	actions?: string[];
	/** Co-located `<route>.server.ts`, absolute, when present. */
	server?: string;
	/** The path the route's types are written against: a catch-all appears
	 *  under its declared name and an optional segment is marked `?`, so
	 *  `/docs/[...rest]` types as `/docs/:rest` while registering
	 *  `/docs/*`. Defaults to `path` for a route with neither. */
	typePath?: string;
};

export type FileRouteScan = {
	/** Unsupported or conflicting route files, one message each. */
	problems: string[];
	routes: ScannedFileRoute[];
};

type ResolvedFileRoutes = {
	output: string;
	roots: FileRouteRoot[];
};

const DEFAULT_DIRECTORY = 'routes';
const DEFAULT_OUTPUT = join('src', 'routes.gen.ts');
const HASH_LENGTH = 6;
const HASH_RADIX = 36;
/* An `.mdx` route is a page of its folder's framework (build/mdx.ts). */
const PAGE_GLOBS: Record<FileRouteFramework, string> = {
	angular: '**/*.{ts,mdx}',
	html: '**/*.html',
	htmx: '**/*.html',
	react: '**/*.{tsx,jsx,mdx}',
	svelte: '**/*.{svelte,mdx}',
	vue: '**/*.{vue,mdx}'
};
const PAGE_EXTENSIONS: Record<FileRouteFramework, readonly string[]> = {
	angular: ['.ts', '.mdx'],
	html: ['.html'],
	htmx: ['.html'],
	react: ['.tsx', '.jsx', '.mdx'],
	svelte: ['.svelte', '.mdx'],
	vue: ['.vue', '.mdx']
};
/* `.tsx`/`.jsx` for a server module that renders JSX itself (a
   converted Next `getStaticProps` that prefetches a component's data). */
const SERVER_EXTENSIONS = [
	'.server.ts',
	'.server.tsx',
	'.server.js',
	'.server.jsx'
];
const CONVENTION_RE = /^(?:.+\.)?(?:error|loading|not-found)\.[^.]+$/;
/* `layout.tsx`, `layout.svelte`, … — a folder's layout, not a route. */
const LAYOUT_RE = /^layout\.[^.]+$/;
const TEST_RE = /\.(?:test|spec)\.[^.]+$/;
const PARAM_RE = /^\[([A-Za-z_$][\w$]*)\]$/;
const CATCH_ALL_RE = /^\[\.\.\.([A-Za-z_$][\w$]*)\]$/;
const OPTIONAL_RE = /^\[\[([A-Za-z_$][\w$]*)\]\]$/;
const OPTIONAL_CATCH_ALL_RE = /^\[\[\.\.\.([A-Za-z_$][\w$]*)\]\]$/;
const GROUP_RE = /^\(([A-Za-z0-9._~-]+)\)$/;
const STATIC_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
/* Frameworks that compose a route's layouts: React at run time, Svelte,
 * Vue and Angular in the page's source. */
const LAYOUT_FRAMEWORKS = new Set<FileRouteFramework>([
	'angular',
	'react',
	'svelte',
	'vue'
]);

/* Frameworks whose route file is served as-is, with no props. */
const STATIC_ONLY_FRAMEWORKS = new Set<FileRouteFramework>(['html', 'htmx']);

const REGISTRY_KEY = Symbol.for('absolutejs.fileRoutes.registry');

type FileRouteRegistry = {
	bySource: Map<string, ScannedFileRoute>;
	roots: FileRouteRoot[];
};

const isRegistry = (value: unknown): value is FileRouteRegistry =>
	typeof value === 'object' &&
	value !== null &&
	'bySource' in value &&
	value.bySource instanceof Map &&
	'roots' in value &&
	Array.isArray(value.roots);

/* One registry per process, shared by every bundled copy of this module
 * (dist/index.js and dist/build.js each inline it). */
const registry = () => {
	const existing = Reflect.get(globalThis, REGISTRY_KEY);
	if (isRegistry(existing)) return existing;
	const created: FileRouteRegistry = { bySource: new Map(), roots: [] };
	Reflect.set(globalThis, REGISTRY_KEY, created);

	return created;
};

const toPosix = (path: string) => path.split(sep).join('/');

const optionsOf = (config: BuildConfig) => {
	const { fileRoutes } = config;
	if (!fileRoutes) return undefined;
	const options: FileRoutesConfig = fileRoutes === true ? {} : fileRoutes;

	return options;
};

/** The route folders and output module for `config`, or `undefined` when
 *  file routing is off. */
export const resolveFileRoutes = (
	config: BuildConfig,
	root = process.cwd()
) => {
	const options = optionsOf(config);
	if (!options) return undefined;
	const directory = options.directory ?? DEFAULT_DIRECTORY;
	const roots: FileRouteRoot[] = [];
	if (config.reactDirectory)
		roots.push({
			dir: resolve(root, config.reactDirectory, directory),
			framework: 'react'
		});
	if (config.svelteDirectory)
		roots.push({
			dir: resolve(root, config.svelteDirectory, directory),
			framework: 'svelte'
		});
	if (config.vueDirectory)
		roots.push({
			dir: resolve(root, config.vueDirectory, directory),
			framework: 'vue'
		});
	if (config.angularDirectory)
		roots.push({
			dir: resolve(root, config.angularDirectory, directory),
			framework: 'angular'
		});
	if (config.htmlDirectory)
		roots.push({
			dir: resolve(root, config.htmlDirectory, directory),
			framework: 'html'
		});
	if (config.htmxDirectory)
		roots.push({
			dir: resolve(root, config.htmxDirectory, directory),
			framework: 'htmx'
		});
	const resolved: ResolvedFileRoutes = {
		output: resolve(root, options.output ?? DEFAULT_OUTPUT),
		roots
	};

	return resolved;
};

const pageExtensionOf = (framework: FileRouteFramework, file: string) =>
	PAGE_EXTENSIONS[framework].find((extension) => file.endsWith(extension));

const isIgnoredSegment = (segment: string) =>
	segment.startsWith('_') || segment.startsWith('.');

/** Whether a file under a route folder is a route. Files and folders
 *  starting with `_` are private (components, helpers); error/loading/
 *  not-found conventions, tests and `.server` modules are not routes. */
const isRouteCandidate = (relativePath: string) => {
	const segments = relativePath.split('/');
	const fileName = segments[segments.length - 1] ?? '';

	return (
		!segments.some(isIgnoredSegment) &&
		!CONVENTION_RE.test(fileName) &&
		!LAYOUT_RE.test(fileName) &&
		!TEST_RE.test(fileName) &&
		!fileName.includes('.server.')
	);
};

/* The layouts wrapping a route, outermost first.
 *
 * A `layout.<ext>` applies to its own folder and everything below it, so
 * the chain is every layout from the route folder's root down to the
 * route's own folder. `routes/layout.tsx` wraps the whole app;
 * `routes/blog/layout.tsx` wraps `/blog/**` inside it.
 *
 * A `(group)` folder participates like any other, which is most of why
 * groups are useful: `(marketing)/layout.tsx` wraps every page in the
 * group without adding a path segment. */
/** The URL a layout wraps: its folder below the route root, without
 *  `(group)` folders, which add no path segment (`(shop)/cart/layout.tsx`
 *  wraps `/cart`). The island persist key derived from it is the same in
 *  every framework, so the React and Svelte root layouts (`/`) rendering
 *  the same island keep one instance across a navigation between them. */
export const layoutScopeFor = (root: FileRouteRoot, layoutPath: string) => {
	const segments = toPosix(relative(root.dir, dirname(layoutPath)))
		.split('/')
		.filter((segment) => segment !== '' && !/^\(.*\)$/.test(segment));

	return `/${segments.join('/')}`;
};

export const layoutsFor = (root: FileRouteRoot, relativePath: string) => {
	const segments = relativePath.split('/').slice(0, -1);
	// A layout wraps its pages' content, which MDX has no way to place.
	const extensions = PAGE_EXTENSIONS[root.framework].filter(
		(extension) => extension !== '.mdx'
	);
	const chain: string[] = [];
	for (let depth = 0; depth <= segments.length; depth += 1) {
		const dir = join(root.dir, ...segments.slice(0, depth));
		const found = extensions
			.map((extension) => join(dir, `layout${extension}`))
			.find((candidate) => existsSync(candidate));
		if (found) chain.push(found);
	}

	return chain;
};

/* The folder guards in front of a route, outermost first.
 *
 * A `layout.server.ts` guards its own folder and everything below it,
 * the way a `layout.<ext>` wraps them — and it is found the same way,
 * so `(admin)/layout.server.ts` guards every route in the group without
 * adding a path segment. It needs no layout component beside it: a
 * guard is a server concern, which is also why every framework's route
 * folder may have one, the static ones included. */
const GUARD_FILES = SERVER_EXTENSIONS.map((suffix) => `layout${suffix}`);

const guardsFor = (root: FileRouteRoot, relativePath: string) => {
	const segments = relativePath.split('/').slice(0, -1);
	const depths = Array.from(
		{ length: segments.length + 1 },
		(_, depth) => depth
	);

	return depths.flatMap((depth) => {
		const dir = join(root.dir, ...segments.slice(0, depth));
		const found = GUARD_FILES.map((file) => join(dir, file)).find(
			(candidate) => existsSync(candidate)
		);

		return found ? [found] : [];
	});
};

/* One path segment of a route file, classified.
 *
 * `group` carries no path of its own: `(marketing)/pricing.tsx` serves
 * `/pricing`, which is the point of a group — folders that organise source
 * without appearing in URLs. `optional` is the only kind that produces more
 * than one route from one file. */
type RouteSegment =
	| { kind: 'catchAll'; name: string }
	| { kind: 'group' }
	| { kind: 'optional'; name: string }
	| { kind: 'param'; name: string }
	| { kind: 'static'; value: string };

const segmentOf = (segment: string): RouteSegment | { error: string } => {
	const param = PARAM_RE.exec(segment);
	if (param?.[1]) return { kind: 'param', name: param[1] };
	const catchAll = CATCH_ALL_RE.exec(segment);
	if (catchAll?.[1]) return { kind: 'catchAll', name: catchAll[1] };
	/* Checked before the optional form, since `[[...rest]]` matches neither
	 * the catch-all nor the optional pattern and would otherwise be reported
	 * as "characters a path segment cannot hold", which says nothing about
	 * what is wrong with it. */
	if (OPTIONAL_CATCH_ALL_RE.test(segment)) {
		return {
			error: `"${segment}" is an optional catch-all, which is not supported. Use "${segment.slice(1, -1)}" and give the parent folder its own route file if the shorter path needs one.`
		};
	}
	const optional = OPTIONAL_RE.exec(segment);
	if (optional?.[1]) return { kind: 'optional', name: optional[1] };
	const group = GROUP_RE.exec(segment);
	if (group) return { kind: 'group' };
	if (segment.startsWith('[') || segment.startsWith('(')) {
		return {
			error: `"${segment}" is not a segment this router understands. Use [param], [...catchAll], [[optional]] or (group).`
		};
	}
	if (!STATIC_SEGMENT_RE.test(segment)) {
		return {
			error: `"${segment}" has characters a URL path segment cannot hold unescaped.`
		};
	}

	return { kind: 'static', value: segment };
};

/* The Elysia path pieces an optional segment expands to: present, and
 * absent. Several optional segments multiply, which is why this returns a
 * list of paths rather than one. */
const expandSegment = (segment: RouteSegment) => {
	if (segment.kind === 'group') return [null];
	if (segment.kind === 'static') return [segment.value];
	if (segment.kind === 'param') return [`:${segment.name}`];
	if (segment.kind === 'catchAll') return ['*'];

	return [`:${segment.name}`, null];
};

/* The path used for TYPING the route, which is not the path it is
 * registered under. Elysia names a catch-all `*`, but the file declared a
 * name for it (`[...rest]`) and `params.rest` is what the route's `load`
 * reads — so the type carries `:rest` and the runtime maps `*` onto it. An
 * optional segment is typed `:name?`, which `FileRouteParams` reads as an
 * optional key. */
const typeSegment = (segment: RouteSegment) => {
	if (segment.kind === 'group') return null;
	if (segment.kind === 'static') return segment.value;
	if (segment.kind === 'optional') return `:${segment.name}?`;

	return `:${segment.name}`;
};

const stripPageExtension = (
	framework: FileRouteFramework,
	relativePath: string
) => {
	const extension = pageExtensionOf(framework, relativePath) ?? '';

	return relativePath.slice(0, relativePath.length - extension.length);
};

const joinPath = (parts: (string | null)[]) =>
	`/${parts.filter((part): part is string => part !== null).join('/')}`;

/* Every path the segments serve. One per combination of present and absent
 * optional segments, longest first so the most specific path is registered
 * before the shorter ones it shadows. */
const expandPaths = (segments: RouteSegment[]) => {
	const combinations = segments.reduce<(string | null)[][]>(
		(paths, segment) =>
			paths.flatMap((parts) =>
				expandSegment(segment).map((part) => [...parts, part])
			),
		[[]]
	);
	const unique = [...new Set(combinations.map(joinPath))];

	return unique.sort(
		(left, right) => right.split('/').length - left.split('/').length
	);
};

export type FileRoutePathResult = {
	/** The name a `[...catchAll]` segment declared, when the route has one. */
	catchAll?: string;
	/** Elysia paths to register, most specific first. More than one only
	 *  when the file has an `[[optional]]` segment. */
	paths: string[];
	/** The path the route's types are written against — see `typeSegment`. */
	typePath: string;
};

/** The Elysia paths a route file serves, from its path inside the route
 *  folder: `index` → `/`, `blog/index` → `/blog`, `blog/[slug]` →
 *  `/blog/:slug`, `docs/[...rest]` → `/docs/*`, `(marketing)/pricing` →
 *  `/pricing`, `[[lang]]/about` → `/:lang/about` and `/about`. */
export const fileRoutePath = (
	framework: FileRouteFramework,
	relativePath: string
) => {
	const segments = stripPageExtension(framework, relativePath).split('/');
	const last = segments[segments.length - 1];
	const routeSegments = last === 'index' ? segments.slice(0, -1) : segments;
	const parsed: RouteSegment[] = [];
	for (const segment of routeSegments) {
		const result = segmentOf(segment);
		if ('error' in result) return result;
		parsed.push(result);
	}
	/* An HTML or HTMX route is a static file: it has no props and no
	 * `load`, so a matched param has nowhere to go and every value of it
	 * would serve byte-identical markup. A `(group)` is still fine — it
	 * organises source and contributes no segment. */
	const dynamic = parsed.find(
		(segment) => segment.kind !== 'group' && segment.kind !== 'static'
	);
	if (dynamic && STATIC_ONLY_FRAMEWORKS.has(framework)) {
		return {
			error: `an ${framework} route is a static file with no props, so it can only use static segments and (group) folders — "${routeSegments[parsed.indexOf(dynamic)]}" would match a value the page cannot read. Serve it from a framework page, or add a hand-written route.`
		};
	}
	/* A catch-all is Elysia's `*`, which matches the rest of the path and so
	 * can only be last. Anything after it would never be reached, and
	 * silently serving a path the file does not describe is worse than
	 * refusing to build it. */
	const catchAllAt = parsed.findIndex(
		(segment) => segment.kind === 'catchAll'
	);
	if (catchAllAt !== -1 && catchAllAt !== parsed.length - 1) {
		return {
			error: `a [...catchAll] segment matches the rest of the path, so it has to be the last one; "${routeSegments[catchAllAt]}" is followed by ${routeSegments
				.slice(catchAllAt + 1)
				.map((segment) => `"${segment}"`)
				.join(', ')}.`
		};
	}
	/* A group names no segment, so a group FILE would serve its parent
	 * folder's path — the same path as that folder's `index`, reported later
	 * as a conflict with a message about two files serving one path. Saying
	 * what is actually wrong is more use than that. */
	const lastParsed = parsed[parsed.length - 1];
	if (lastParsed?.kind === 'group' && last !== 'index') {
		return {
			error: `"${last}" is a (group), which contributes no path segment — a group names a folder, not a route file. Rename it, or move it into the group folder as "index".`
		};
	}
	const duplicate = parsed
		.flatMap((segment) =>
			segment.kind === 'group' || segment.kind === 'static'
				? []
				: [segment.name]
		)
		.find((name, index, names) => names.indexOf(name) !== index);
	if (duplicate !== undefined) {
		return {
			error: `two segments are both named "${duplicate}"; one would overwrite the other in params.`
		};
	}
	const catchAllSegment = parsed[catchAllAt];
	const result: FileRoutePathResult = {
		...(catchAllSegment?.kind === 'catchAll'
			? { catchAll: catchAllSegment.name }
			: {}),
		paths: expandPaths(parsed),
		typePath: joinPath(parsed.map(typeSegment))
	};

	return result;
};

const pascalSegment = (segment: string) => {
	const words = segment.split(/[^A-Za-z0-9]+/).filter(Boolean);

	return words
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('');
};

/** A route's page name: `Route` + its path in PascalCase + a short hash of
 *  the framework and file path, so two routes never share a manifest key
 *  (`blog/[slug]` and `blog-slug` both read `BlogSlug`). Letters and digits
 *  only, so every manifest key derivation leaves it unchanged. */
export const fileRoutePageName = (
	framework: FileRouteFramework,
	relativePath: string
) => {
	const stem = stripPageExtension(framework, relativePath);
	const readable = stem.split('/').map(pascalSegment).join('');
	const hash = Bun.hash(`${framework}:${stem}`)
		.toString(HASH_RADIX)
		.slice(-HASH_LENGTH)
		.padStart(HASH_LENGTH, '0');

	return `Route${readable}${hash}`;
};

const findServerModule = (framework: FileRouteFramework, source: string) => {
	const extension = pageExtensionOf(framework, source) ?? extname(source);
	const stem = source.slice(0, source.length - extension.length);

	return SERVER_EXTENSIONS.map((suffix) => `${stem}${suffix}`).find(
		(candidate) => existsSync(candidate)
	);
};

/* One route file, as the routes it serves. More than one only for an
 * `[[optional]]` segment, and they share everything but the path: one page,
 * one manifest entry, one server module, registered twice. */
const routesFromFile = (
	root: FileRouteRoot,
	relativePath: string,
	problems: string[]
) => {
	const source = join(root.dir, relativePath);
	const mapped = fileRoutePath(root.framework, relativePath);
	if ('error' in mapped) {
		problems.push(
			`${toPosix(relative(process.cwd(), source))}: ${mapped.error}`
		);
		const none: ScannedFileRoute[] = [];

		return none;
	}
	const layouts = layoutsFor(root, relativePath);
	const guards = guardsFor(root, relativePath);
	/* A layout that cannot be applied is worse than no layout: the page
	 * renders without its chrome and nothing says so. React composes them
	 * at run time, Svelte and Vue in the page's source; the rest do not
	 * yet, so a `layout.<ext>` in one of those route folders is
	 * reported. */
	if (layouts.length > 0 && !LAYOUT_FRAMEWORKS.has(root.framework)) {
		problems.push(
			`${toPosix(relative(process.cwd(), layouts[0] ?? ''))}: layouts are applied to React, Svelte, Vue and Angular routes so far, so this file would be ignored. Remove it, or move the route to one of those route folders.`
		);
	}
	const server = findServerModule(root.framework, source);
	const named = server ? namedActionsFor(server, mapped.paths, problems) : [];
	const serverOnly = server
		? clientNoneFor(root.framework, server, problems)
		: false;
	const shared: Omit<ScannedFileRoute, 'path'> = {
		framework: root.framework,
		name: fileRoutePageName(root.framework, relativePath),
		server,
		source,
		...(server && exportsAction(server) ? { action: true } : {}),
		...(serverOnly ? { serverOnly: true } : {}),
		...(named.length > 0 ? { actions: named } : {}),
		typePath: mapped.typePath,
		...(mapped.catchAll === undefined ? {} : { catchAll: mapped.catchAll }),
		...(guards.length > 0 ? { guards } : {}),
		...(layouts.length > 0 && LAYOUT_FRAMEWORKS.has(root.framework)
			? {
					layouts,
					layoutScopes: layouts.map((layout) =>
						layoutScopeFor(root, layout)
					)
				}
			: {})
	};

	return mapped.paths.map((path) => {
		const route: ScannedFileRoute = { ...shared, path };

		return route;
	});
};

const scanRoot = (root: FileRouteRoot, problems: string[]) => {
	if (!existsSync(root.dir)) return [];
	const glob = new Glob(PAGE_GLOBS[root.framework]);
	const files = [...glob.scanSync({ cwd: root.dir })]
		.map(toPosix)
		.filter(isRouteCandidate)
		.sort();

	return files.flatMap((file) => routesFromFile(root, file, problems));
};

const conflictMessage = (route: ScannedFileRoute, existing: ScannedFileRoute) =>
	`${toPosix(relative(process.cwd(), route.source))} and ${toPosix(
		relative(process.cwd(), existing.source)
	)} both serve ${route.path}; keep one.`;

/* The first file for a path wins (frameworks in config order, files in
 * sorted order); every other one is a problem. */
const reportConflicts = (routes: ScannedFileRoute[], problems: string[]) => {
	const byPath = new Map<string, ScannedFileRoute>();
	for (const route of routes) {
		const existing = byPath.get(route.path);
		if (existing) problems.push(conflictMessage(route, existing));
		else byPath.set(route.path, route);
	}

	return [...byPath.values()];
};

/* A `layout.server.ts` is read for `beforeHandle` and nothing else. A
 * `load` there looks like it should feed the layout its data, as it does
 * in other frameworks, and here it would simply never run — so it is
 * said, once per file, rather than left to be discovered. */
const GUARD_LOAD_RE =
	/^\s*export\s+(?:const|let|var|async\s+function|function)\s+load\b/m;

const guardProblems = (routes: readonly ScannedFileRoute[]) =>
	[...new Set(routes.flatMap((route) => route.guards ?? []))]
		.filter((guard) => GUARD_LOAD_RE.test(readFileSync(guard, 'utf8')))
		.map(
			(guard) =>
				`${toPosix(relative(process.cwd(), guard))}: a layout.server module is run for its \`beforeHandle\` only; this \`load\` is never called. Load a route's data in its own <route>.server.ts.`
		);

/* `export const ssr = false` asks the browser to render the page, and an
 * HTML or HTMX route has nothing for it to render with: the file is the
 * page. Said rather than ignored, since the route would otherwise look
 * as if it had been switched over. */
const SSR_EXPORT_RE = /^\s*export\s+(?:const|let|var)\s+ssr\b/m;

const SSR_IGNORED_REASONS: Partial<Record<FileRouteFramework, string>> = {
	html: 'an HTML or HTMX route, which is served as the file it is',
	htmx: 'an HTML or HTMX route, which is served as the file it is'
};

const staticSsrProblems = (routes: readonly ScannedFileRoute[]) =>
	[
		...new Map(
			routes.flatMap((route) => {
				const reason = SSR_IGNORED_REASONS[route.framework];
				const ignored: [string, string][] =
					route.server && reason ? [[route.server, reason]] : [];

				return ignored;
			})
		)
	]
		.filter(([server]) => SSR_EXPORT_RE.test(readFileSync(server, 'utf8')))
		.map(
			([server, reason]) =>
				`${toPosix(relative(process.cwd(), server))}: \`ssr\` does nothing for ${reason}.`
		);

/* `export const action = defineAction(…)` — a route's own form action
 * (core/pageAction.ts). Read from the source, as `ssr` is: the generated
 * module imports a server module that has one when the server starts,
 * because a route's schema has to exist when the route is registered,
 * and every other server module stays lazily imported. */
const ACTION_EXPORT_RE = /^\s*export\s+const\s+action\b/m;

const exportsAction = (server: string) =>
	ACTION_EXPORT_RE.test(readFileSync(server, 'utf8'));

/* `export const client = 'none'`: the page renders on the server only.
 * Read from the source, as `action` is, because the build decides from it
 * not to build the page's client bundle — so it is honoured only as the
 * literal, the one form the build and the server are sure to read alike,
 * and any other `client` export is said rather than half-applied. */
const CLIENT_EXPORT_RE = /^\s*export\s+(?:const|let|var)\s+client\b/m;
const CLIENT_NONE_EXPORT_RE =
	/^\s*export\s+const\s+client\s*(?::\s*'none'\s*)?=\s*(['"])none\1\s*(?:as\s+const\s*)?;?\s*$/m;

const clientNoneFor = (
	framework: FileRouteFramework,
	server: string,
	problems: string[]
) => {
	const source = readFileSync(server, 'utf8');
	if (!CLIENT_EXPORT_RE.test(source)) return false;
	const where = toPosix(relative(process.cwd(), server));
	if (STATIC_ONLY_FRAMEWORKS.has(framework)) {
		problems.push(
			`${where}: \`client\` does nothing for an HTML or HTMX route, which has no JavaScript of its own to leave out.`
		);

		return false;
	}
	if (!CLIENT_NONE_EXPORT_RE.test(source)) {
		problems.push(
			`${where}: write \`client\` as \`export const client = 'none'\` — the build reads it from the source to leave the page's client bundle out, so it has to be the literal.`
		);

		return false;
	}
	if (SSR_EXPORT_RE.test(source)) {
		problems.push(
			`${where}: \`client = 'none'\` renders the page on the server with no JavaScript, and \`ssr = false\` renders it in the browser only — together nothing renders it. Keep one.`
		);

		return false;
	}

	return true;
};

/* `export const actions = { publish, remove }` — a route's named
 * actions, each at the route's path with `/_name` after it. An
 * underscore segment is one no route file can claim: files and folders
 * that start with `_` are private (`isIgnoredSegment`), so the address
 * of a named action cannot be another route's.
 *
 * A catch-all route has nowhere to put one: `/docs/*` already answers
 * `/docs/anything/_publish`, as the page. */
const namedActionsFor = (
	server: string,
	paths: readonly string[],
	problems: string[]
) => {
	const found = namedActionsOf(readFileSync(server, 'utf8'));
	if (!found) return [];
	const where = toPosix(relative(process.cwd(), server));
	if ('problem' in found) {
		problems.push(`${where}: ${found.problem}`);

		return [];
	}
	if (found.names.length > 0 && paths.some((path) => path.endsWith('*'))) {
		problems.push(
			`${where}: a catch-all route cannot have named actions — its path already matches every address under it, so \`${paths[0]}/_${found.names[0]}\` would be the page. Use \`export const action\`, or a route without a catch-all.`
		);

		return [];
	}

	return found.names;
};

const compareRoutes = (left: ScannedFileRoute, right: ScannedFileRoute) =>
	left.path.localeCompare(right.path) ||
	left.framework.localeCompare(right.framework);

const remember = (roots: FileRouteRoot[], routes: ScannedFileRoute[]) => {
	const state = registry();
	state.roots = roots;
	state.bySource = new Map(routes.map((route) => [route.source, route]));
};

/** Scan every route folder. Records the result so the build and the dev
 *  server can map a route file to its page name.
 *
 *  `root` is the project the config's directories are relative to, and
 *  defaults to the working directory, which is what every build, dev and
 *  typecheck caller wants. It exists for a caller that derives a project
 *  OTHER than the one it is running in — the manifest-key and route-map
 *  declarations take a `projectRoot` and used to scan the working
 *  directory regardless, so for a workspace service with its own root the
 *  file routes went missing from the derivation. */
export const scanFileRoutes = (config: BuildConfig, root = process.cwd()) => {
	const resolved = resolveFileRoutes(config, root);
	const problems: string[] = [];
	if (!resolved) {
		remember([], []);
		const empty: FileRouteScan = { problems, routes: [] };

		return empty;
	}
	const scanned = resolved.roots.flatMap((routeRoot) =>
		scanRoot(routeRoot, problems)
	);
	const routes = reportConflicts(scanned, problems).sort(compareRoutes);
	problems.push(...guardProblems(routes), ...staticSsrProblems(routes));
	remember(resolved.roots, routes);
	const scan: FileRouteScan = { problems, routes };

	return scan;
};

const quote = (value: string) =>
	`'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const ADAPTERS: Record<
	FileRouteFramework,
	{ name: string; specifier: string }
> = {
	angular: {
		name: 'angularFileRoute',
		specifier: '@absolutejs/absolute/angular/server'
	},
	html: {
		name: 'htmlFileRoute',
		specifier: '@absolutejs/absolute'
	},
	htmx: {
		name: 'htmxFileRoute',
		specifier: '@absolutejs/absolute'
	},
	react: {
		name: 'reactFileRoute',
		specifier: '@absolutejs/absolute/react/server'
	},
	svelte: {
		name: 'svelteFileRoute',
		specifier: '@absolutejs/absolute/svelte/server'
	},
	vue: {
		name: 'vueFileRoute',
		specifier: '@absolutejs/absolute/vue/server'
	}
};

const renderRoute = (route: ScannedFileRoute, outputDir: string) => {
	const page = quote(importSpecifier(outputDir, route.source));
	const server = route.server
		? quote(importSpecifier(outputDir, route.server))
		: undefined;
	const serverType = server ? `typeof import(${server})` : 'undefined';
	const source = quote(toPosix(relative(process.cwd(), route.source)));
	/* The first type argument is the route's TYPE path, not the path it
	 * registers under: `/docs/*` carries no name for its catch-all, so a
	 * `load` typed against it could not read `params.rest`. They are the
	 * same string for a route with no catch-all and no optional segment.
	 *
	 * A static route takes no page type. There is no module to type — the
	 * build copies the `.html` file and the manifest holds where it landed
	 * — and `typeof import('./about.html')` would be meaningless even if
	 * the specifier kept its extension. */
	/* Angular's second type argument is the page's request CONTEXT, not its
	 * props — `usePageContext<Context>()` is how data reaches an Angular
	 * component, and a route's `load` returns that context.
	 *
	 * `Context` is a type-only export, so `typeof import(page)` cannot
	 * reach it (that is the module's value namespace). A type-level
	 * `import(page).Context` can, but only if the page actually exports it,
	 * so the source is checked for the export and anything else falls back
	 * to a permissive record. A miss costs precision, not correctness: the
	 * `load` return stops being checked against the page's own type. A
	 * false positive is a type error in the generated module naming this
	 * route, which is visible rather than silent. */
	const angularContextType = () => {
		const declared = /^\s*export\s+(?:type|interface)\s+Context\b/m.test(
			readFileSync(route.source, 'utf8')
		);

		return declared ? `import(${page}).Context` : 'Record<string, unknown>';
	};
	/* The middle argument is what `load` has to satisfy, and it differs by
	 * framework: the page component's props for React, Svelte and Vue, the
	 * page's request context for Angular, and nothing at all for a static
	 * page, which has neither. */
	const middleArgument = () => {
		if (STATIC_ONLY_FRAMEWORKS.has(route.framework)) return [];
		if (route.framework === 'angular')
			return [`\t\t${angularContextType()},`];

		return [`\t\ttypeof import(${page}),`];
	};
	const typeArguments = [
		`\t\t${quote(route.typePath ?? route.path)},`,
		...middleArgument(),
		`\t\t${serverType}`
	];
	const lines = [
		`\t${ADAPTERS[route.framework].name}<`,
		...typeArguments,
		`\t>({`,
		...(route.catchAll ? [`\t\tcatchAll: ${quote(route.catchAll)},`] : []),
		/* Outermost first: the order they run in. */
		...(route.guards && route.guards.length > 0
			? [
					`\t\tguards: [`,
					...route.guards.map(
						(guard) =>
							`\t\t\t() => import(${quote(importSpecifier(outputDir, guard))}),`
					),
					`\t\t],`
				]
			: []),
		/* Outermost first, so the adapter and the hydration index can
		 * compose them in the same order the server rendered them. */
		...(route.layouts && route.layouts.length > 0
			? [
					`\t\tlayouts: [`,
					...route.layouts.map(
						(layout) =>
							`\t\t\t() => import(${quote(importSpecifier(outputDir, layout))}),`
					),
					`\t\t],`,
					`\t\tlayoutScopes: ${JSON.stringify(route.layoutScopes ?? [])},`
				]
			: []),
		`\t\tname: ${quote(route.name)},`,
		// Svelte pages render from their compiled module in the manifest;
		// importing the `.svelte` source on the server is never needed.
		...(route.framework === 'react'
			? [`\t\tpage: () => import(${page}),`]
			: []),
		`\t\tpath: ${quote(route.path)},`,
		...(server ? [`\t\tserver: () => import(${server}),`] : []),
		// `typePath` sorts last and is only written when it differs, so the
		// comma after `source` belongs to it.
		...(route.typePath && route.typePath !== route.path
			? [
					`\t\tsource: ${source},`,
					`\t\ttypePath: ${quote(route.typePath)}`
				]
			: [`\t\tsource: ${source}`]),
		`\t})`
	];

	return lines.join('\n');
};

const ACTIONS_PLUGIN = `new Elysia({ name: 'absolutejs-file-route-actions' })`;

/* The routes' own form actions, as the plugin the app `.use()`s.
 *
 * A real Elysia instance, written out route by route, and not something
 * `fileRoutes()` registers at run time: the typed client finds an app's
 * form routes in the app's TYPE, and a type can only come from code the
 * compiler sees. Each action is the `.post(path, { form }, handler)` an
 * app would write by hand, with the action's own `form` and `handler`.
 *
 * Always exported, empty when no route has an action, so a server can
 * `.use(routeActions)` once and never revisit it. */
type RouteWithServer = ScannedFileRoute & { server: string };

const hasActions = (route: ScannedFileRoute): route is RouteWithServer =>
	route.server !== undefined &&
	(route.action === true || (route.actions ?? []).length > 0);

const routeActionsOf = (
	routes: ScannedFileRoute[],
	outputDir: string,
	root: string
) => {
	const withActions = routes.filter(hasActions);
	// One import per server module: an `[[optional]]` route is two
	// paths from one file.
	const servers = [...new Set(withActions.map((route) => route.server))];
	const index = (server: string) => servers.indexOf(server);
	const metadata: string[] = [];
	const post = (route: RouteWithServer, name?: string) => {
		const path =
			name === undefined ? route.path : namedActionPath(route.path, name);
		const slot = index(route.server);
		const action =
			name === undefined ? `action${slot}` : `actions${slot}.${name}`;
		const key = actionKey({
			binding: name === undefined ? 'action' : `actions.${name}`,
			page: `page:${route.name}:${route.path}`,
			path,
			server: `module:${toPosix(relative(root, route.server))}`
		});
		metadata.push(
			`\t\t{ handler: ${action}.handler, key: ${quote(key)}, path: ${quote(path)} },`
		);

		return `\t.post(${quote(path)}, { form: ${action}.form }, ${action}.handler)`;
	};
	const posts = withActions.flatMap((route) => [
		...(route.action ? [post(route)] : []),
		...(route.actions ?? []).map((name) => post(route, name))
	]);
	const importOf = (server: string) => {
		const routesOf = withActions.filter((route) => route.server === server);
		const names = [
			...(routesOf.some((route) => route.action)
				? [`action as action${index(server)}`]
				: []),
			...(routesOf.some((route) => (route.actions ?? []).length > 0)
				? [`actions as actions${index(server)}`]
				: [])
		];

		return `import { ${names.join(', ')} } from ${quote(importSpecifier(outputDir, server))};`;
	};

	return {
		body:
			posts.length === 0
				? `export const routeActions = ${ACTIONS_PLUGIN};`
				: [
						`export const routeActions = ${ACTIONS_PLUGIN}`,
						`\t.use(formActions())`,
						...posts
					]
						.join('\n')
						.concat(
							';\n\n',
							[
								"if (process.env.ABSOLUTE_CAPTURE_ACTIONS === '1') {",
								"\tObject.defineProperty(routeActions, Symbol.for('absolutejs.actionSources'), { value: [",
								...metadata,
								'\t] });',
								'}'
							].join('\n')
						),
		imports: servers.map(importOf)
	};
};

/** The route module's source. */
export const renderFileRouteModule = (
	routes: ScannedFileRoute[],
	output: string,
	root = process.cwd()
) => {
	const outputDir = dirname(output);
	const frameworks = [...new Set(routes.map((route) => route.framework))]
		.sort()
		.map((framework) => ADAPTERS[framework]);
	/* Grouped by specifier: `htmlFileRoute` and `htmxFileRoute` both come
	 * from the package root, and two imports of one module is something a
	 * linter in the app's own project would flag. */
	const bySpecifier = new Map<string, string[]>();
	for (const adapter of frameworks) {
		bySpecifier.set(adapter.specifier, [
			...(bySpecifier.get(adapter.specifier) ?? []),
			adapter.name
		]);
	}
	const actions = routeActionsOf(routes, outputDir, root);
	const imports = [
		`import { Elysia } from 'elysia';`,
		`import type { FileRouteDefinition } from '@absolutejs/absolute';`,
		...(actions.imports.length > 0
			? [`import { formActions } from '@absolutejs/absolute';`]
			: []),
		...[...bySpecifier.entries()].map(
			([specifier, names]) =>
				`import { ${names.join(', ')} } from '${specifier}';`
		),
		...actions.imports
	];
	const body =
		routes.length === 0
			? 'export const routeTree: readonly FileRouteDefinition[] = [];'
			: [
					'export const routeTree: readonly FileRouteDefinition[] = [',
					routes
						.map((route) => renderRoute(route, outputDir))
						.join(',\n'),
					'];'
				].join('\n');

	return [
		'// Generated by AbsoluteJS from your route files (`fileRoutes` in',
		'// absolute.config.ts). Do not edit: it is rewritten whenever a route',
		'// file is added, renamed or removed.',
		...imports,
		'',
		body,
		'',
		actions.body,
		''
	].join('\n');
};

const writeIfChanged = (path: string, contents: string) => {
	const current = existsSync(path) ? readFileSync(path, 'utf-8') : undefined;
	if (current === contents) return false;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);

	return true;
};

/** Scan the route folders and (re)write the route module when its contents
 *  change. `undefined` when file routing is off. */
export const ensureFileRouteModule = (
	config: BuildConfig,
	root = process.cwd()
) => {
	try {
		syncFileRoutes(config, root);
	} catch {
		/* the build reports it */
	}
};
export const syncFileRoutes = (config: BuildConfig, root = process.cwd()) => {
	const resolved = resolveFileRoutes(config, root);
	if (!resolved) {
		remember([], []);

		return undefined;
	}
	const scan = scanFileRoutes(config, root);
	const written = writeIfChanged(
		resolved.output,
		renderFileRouteModule(scan.routes, resolved.output, root)
	);

	return {
		...scan,
		graph: fileRouteGraph(scan.routes, root, resolved.output),
		output: resolved.output,
		written
	};
};

const rootFor = (source: string) =>
	registry().roots.find((root) => source.startsWith(`${root.dir}${sep}`));

/** The route a source file is, when it is one: from the last scan, or from
 *  its path when it was created since. */
export const fileRouteFor = (source: string) => {
	const absolute = isAbsolute(source) ? source : resolve(source);
	const known = registry().bySource.get(absolute);
	if (known) return known;
	const root = rootFor(absolute);
	if (!root) return undefined;
	const relativePath = toPosix(relative(root.dir, absolute));
	if (!pageExtensionOf(root.framework, relativePath)) return undefined;
	if (!isRouteCandidate(relativePath)) return undefined;

	/* The first of the file's routes. A file with an `[[optional]]` segment
	 * serves several paths, but they share the page name, source and server
	 * module, which is all a caller here asks for — the dev server wants to
	 * know which page a changed file is. */
	return routesFromFile(root, relativePath, [])[0];
};
/** The URL a file-route layout wraps, when `source` is one (`/` for
 *  `routes/layout.tsx`): what its islands derive a `persist` key from
 *  (build/layoutIslandPersist.ts). */
export const fileRouteLayoutScope = (source: string) => {
	const absolute = isAbsolute(source) ? source : resolve(source);
	const root = rootFor(absolute);
	if (!root || !LAYOUT_FRAMEWORKS.has(root.framework)) return undefined;
	const fileName = absolute.slice(absolute.lastIndexOf(sep) + 1);
	if (!LAYOUT_RE.test(fileName)) return undefined;
	if (!pageExtensionOf(root.framework, fileName)) return undefined;

	return layoutScopeFor(root, absolute);
};
export const fileRouteNamed = (name: string) =>
	[...registry().bySource.values()].find((route) => route.name === name);
export const fileRouteRootOf = (framework: FileRouteFramework) =>
	registry().roots.find((root) => root.framework === framework)?.dir;
export const fileRoutesOf = (framework: FileRouteFramework) =>
	[...registry().bySource.values()].filter(
		(route) => route.framework === framework
	);
export const isInFileRouteRoot = (path: string) =>
	rootFor(isAbsolute(path) ? path : resolve(path)) !== undefined;

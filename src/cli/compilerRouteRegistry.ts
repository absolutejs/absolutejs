import { actionKey, type FileRouteGraph } from '../build/fileRouteGraph';
import type { ElysiaGraph } from './elysiaGraph';

type Captured = Extract<ElysiaGraph, { kind: 'captured' }>;
type Route = Extract<Captured['registrations'][number], { kind: 'route' }>;
type Status = 'matched' | 'missing' | 'opaque' | 'ambiguous' | 'unverified';
type Link = {
	readonly registrations: readonly number[];
	readonly status: Status;
};
export type CompilerRouteRegistry = {
	readonly files?: FileRouteGraph;
	readonly capture: ElysiaGraph;
	/** Parallel to files.pages and files.actions. References are capture ordinals. */
	readonly pages: readonly Link[];
	readonly actions: readonly Link[];
	/** File handlers with no corresponding declaration in this build. */
	readonly unmatched: readonly number[];
	/** Registration indices whose middleware cannot be resolved. A page
	 * identity match alone never establishes eligibility for dispatch. */
	readonly opaqueMiddleware: readonly number[];
};

const add = (index: Map<string, number[]>, key: string, id: number) => {
	const list = index.get(key);
	if (list) list.push(id);
	else index.set(key, [id]);
};

const pageKey = (source: string, path: string) =>
	JSON.stringify([source, path]);

// Blocks reference earlier entries. Resolve each shared chain once.
const opaqueRoutes = (capture: Captured) => {
	const known: boolean[] = [];
	const resolved = (id: number | null) => id === null || known[id] === true;
	for (const block of capture.blocks) {
		if (block.kind === 'hooks') known.push(resolved(block.parent));
		else if (block.kind === 'combine')
			known.push(resolved(block.outer) && resolved(block.inner));
		else known.push(false);
	}

	return (route: Route) =>
		![route.inherited, route.application, route.local].every(resolved);
};

const link = (registrations: readonly number[], status: Status): Link => ({
	registrations,
	status
});

// A path can identify a POST candidate but never the generated action binding.
// Keep every prefix possibility and require provenance before trusting one.
const postPaths = (path: string) => {
	const paths = new Set([path]);
	for (
		let offset = path.indexOf('/', 1);
		offset >= 0;
		offset = path.indexOf('/', offset + 1)
	)
		paths.add(path.slice(offset));

	return paths;
};

export const compilerRouteRegistry = (
	files: FileRouteGraph | undefined,
	capture: ElysiaGraph
): CompilerRouteRegistry => {
	const pages = files?.pages ?? [];
	const actions = files?.actions ?? [];
	const unmatched: number[] = [];
	const opaqueMiddleware: number[] = [];
	if (capture.kind === 'opaque')
		return {
			actions: actions.map(() => link([], 'opaque')),
			capture,
			files,
			opaqueMiddleware,
			pages: pages.map(() => link([], 'opaque')),
			unmatched
		};
	const byPage = new Map<string, number[]>();
	const destinations = new Map<string, number[]>();
	const posts = new Map<string, number[]>();
	const postDestinations = new Map<string, number[]>();
	const byAction = new Map<string, number[]>();
	const keys = new Set(actions.map(actionKey));
	const declarations = new Set(
		pages.map((page) => pageKey(page.page, page.path))
	);
	const actionPaths = new Set(actions.map((action) => action.path));
	const opaque = opaqueRoutes(capture);
	const incomplete = capture.registrations.some(
		(row) => row.kind === 'opaque'
	);
	capture.registrations.forEach((row, id) => {
		if (row.kind !== 'route') return;
		if (opaque(row)) opaqueMiddleware.push(id);
		if (row.method === 'POST' || row.method === 'ALL')
			add(postDestinations, row.path, id);
		if (row.actionKey && row.method === 'POST') {
			if (!keys.has(row.actionKey)) unmatched.push(id);
			else add(byAction, row.actionKey, id);
		} else if (row.method === 'POST' && actionPaths.size) {
			for (const path of postPaths(row.path))
				if (actionPaths.has(path)) add(posts, path, id);
		}
		if (row.method === 'GET' || row.method === 'ALL')
			add(destinations, row.path, id);
		if (!row.file) return;
		const key = pageKey(row.file, row.declaredPath ?? row.path);
		if (row.method !== 'GET' || !declarations.has(key)) unmatched.push(id);
		else add(byPage, key, id);
	});
	const missing: Status = incomplete ? 'opaque' : 'missing';
	const pageLinks = pages.map((page) => {
		const ids = byPage.get(pageKey(page.page, page.path)) ?? [];
		const [first] = ids;
		if (first === undefined) return link([], missing);
		const row = capture.registrations[first];
		if (row?.kind !== 'route') return link(ids, 'opaque');
		if (ids.length > 1 || destinations.get(row.path)?.length !== 1)
			return link(ids, 'ambiguous');
		if (incomplete || !row.declaredPath) return link(ids, 'opaque');

		return link(ids, 'matched');
	});
	const actionLinks = actions.map((action) => {
		const verified = byAction.get(actionKey(action));
		if (verified) {
			const [first] = verified;
			const row =
				first === undefined ? undefined : capture.registrations[first];
			if (row?.kind !== 'route' || incomplete)
				return link(verified, 'opaque');
			if (
				verified.length !== 1 ||
				postDestinations.get(row.path)?.length !== 1
			)
				return link(verified, 'ambiguous');

			return link(verified, 'matched');
		}
		const ids = posts.get(action.path) ?? [];
		if (!ids.length) return link(ids, missing);
		if (ids.length > 1) return link(ids, 'ambiguous');

		return link(ids, incomplete ? 'opaque' : 'unverified');
	});

	return {
		actions: actionLinks,
		capture,
		files,
		opaqueMiddleware,
		pages: pageLinks,
		unmatched
	};
};

// Diagnostics contain counts only. URLs, source names and user data stay local.
export const registrySummary = (registry: CompilerRouteRegistry) => {
	const counts: Record<Status, number> = {
		ambiguous: 0,
		matched: 0,
		missing: 0,
		opaque: 0,
		unverified: 0
	};
	for (const item of registry.pages) counts[item.status]++;
	for (const item of registry.actions) counts[item.status]++;

	return {
		...counts,
		capture: registry.capture.kind,
		event: 'compiler-route-registry',
		opaqueMiddleware: registry.opaqueMiddleware.length,
		unmatched: registry.unmatched.length
	};
};

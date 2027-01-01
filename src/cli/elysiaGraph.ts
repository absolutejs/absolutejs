import type { FileRouteGraph } from '../build/fileRouteGraph';
import { routeSourceOf } from '../core/routeSources';

// Elysia 2 RC stores registration snapshots as linked chains. Preserve sharing
// and registration order without invoking app.routes (which runs introspection).
const phases = new Set([
	'request',
	'parse',
	'transform',
	'beforeHandle',
	'afterHandle',
	'mapResponse',
	'afterResponse',
	'error',
	'trace',
	'start',
	'stop'
]);

type Hook = { readonly phase: string; readonly handler: number };
type Scope = 'global' | 'plugin' | 'local' | 'route';
type Block =
	| { readonly kind: 'opaque' }
	| {
			readonly kind: 'hooks';
			readonly scope: Scope;
			readonly hooks: readonly Hook[];
			readonly parent: number | null;
	  }
	| {
			readonly kind: 'combine';
			readonly outer: number | null;
			readonly inner: number | null;
	  };
type Registration =
	| { readonly kind: 'opaque' }
	| {
			readonly kind: 'route';
			readonly actionKey?: string;
			readonly method: string;
			readonly path: string;
			readonly owner: number;
			readonly inherited: number | null;
			readonly application: number | null;
			readonly local: number | null;
			readonly declaredPath?: string;
			readonly file?: FileRouteGraph['modules'][number]['id'];
	  };

export type ElysiaGraph =
	| { readonly kind: 'opaque' }
	| {
			readonly kind: 'captured';
			readonly schema: 1;
			readonly registrations: readonly Registration[];
			readonly owners: readonly ('root' | 'plugin')[];
			readonly blocks: readonly Block[];
	  };

const MIN_FIELDS = 4;
const MAX_FIELDS = 8;
const opaque = { kind: 'opaque' } as const;
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const ordinal = (ids: Map<unknown, number>, value: unknown) => {
	const id = ids.get(value) ?? ids.size;
	ids.set(value, id);

	return id;
};

// Never retain handler bodies, plugin seeds, request data or schema values.
const readHooks = (input: unknown, handlers: Map<unknown, number>) => {
	if (!record(input)) return undefined;
	const hooks: Hook[] = [];
	for (const phase of Object.keys(input)) {
		if (!phases.has(phase)) return undefined;
		const value: unknown = Object.getOwnPropertyDescriptor(
			input,
			phase
		)?.value;
		if (value === undefined) return undefined;
		const list: unknown[] = Array.isArray(value) ? value : [value];
		if (!list.every((item) => typeof item === 'function')) return undefined;
		hooks.push(
			...list.map((item) => ({ handler: ordinal(handlers, item), phase }))
		);
	}

	return hooks;
};

const chains = () => {
	const blocks: Block[] = [];
	const ids = new Map<object, number>();
	const handlers = new Map<unknown, number>();
	const pending = new Set<object>();
	const append = (block: Block) => blocks.push(block) - 1;
	const hooks = (value: unknown, scope: Scope, parent: number | null) => {
		const entries = readHooks(value, handlers);

		return entries
			? { hooks: entries, kind: 'hooks' as const, parent, scope }
			: opaque;
	};
	const local = (value: unknown) =>
		value === undefined ? null : append(hooks(value, 'route', null));
	const visit: (value: unknown) => number | null = (value) => {
		if (value === undefined) return null;
		if (!record(value) || pending.has(value)) return append(opaque);
		const existing = ids.get(value);
		if (existing !== undefined) return existing;
		pending.add(value);
		const id = append(describe(value));
		pending.delete(value);
		ids.set(value, id);

		return id;
	};
	const describe = (node: Record<string, unknown>) => {
		// Named installs, deduplication and callback scopes need Elysia's resolver.
		if (
			node.key !== undefined ||
			node.dup ||
			node.callback ||
			node.inner ||
			node.propagated
		)
			return opaque;
		if ('combine' in node) {
			const outer = visit(node.over);

			return {
				inner: visit(node.combine),
				kind: 'combine' as const,
				outer
			};
		}
		const scope = node.scope === undefined ? 'local' : node.scope;
		if (scope !== 'global' && scope !== 'plugin' && scope !== 'local')
			return opaque;

		return hooks(node.added, scope, visit(node.parent));
	};

	return { blocks, local, visit };
};

// Only the generated plugin owns these records. A reused handler may
// back several optional or named actions, including under a mount prefix.
type Origin = { key: string; path: string };
const originsOf = (owner: object) => {
	const index = new Map<unknown, Origin[]>();
	const entries: unknown = Object.getOwnPropertyDescriptor(
		owner,
		Symbol.for('absolutejs.actionSources')
	)?.value;
	if (!Array.isArray(entries)) return index;
	for (const entry of entries) {
		if (
			!record(entry) ||
			typeof entry.handler !== 'function' ||
			typeof entry.path !== 'string' ||
			typeof entry.key !== 'string'
		)
			continue;
		const list = index.get(entry.handler) ?? [];
		list.push({ key: entry.key, path: entry.path });
		index.set(entry.handler, list);
	}

	return index;
};

const actionLookup = () => {
	const owners = new WeakMap<object, ReturnType<typeof originsOf>>();

	return (owner: object, handler: unknown, path: string) => {
		const index = owners.get(owner) ?? originsOf(owner);
		owners.set(owner, index);
		const matches = index
			.get(handler)
			?.filter((entry) => path.endsWith(entry.path));

		return matches?.length === 1 ? matches[0]?.key : undefined;
	};
};

const snapshot = (app: object, rows: unknown[]) => {
	const owners = new Map<unknown, number>([[app, 0]]);
	const action = actionLookup();
	const { blocks, local, visit } = chains();
	const registrations = rows.map((row: unknown): Registration => {
		if (
			!Array.isArray(row) ||
			row.length < MIN_FIELDS ||
			row.length > MAX_FIELDS
		)
			return opaque;
		const [
			method,
			path,
			handler,
			owner,
			route,
			chain,
			inherited,
			macro
		]: unknown[] = row;
		if (
			typeof method !== 'string' ||
			typeof path !== 'string' ||
			!record(owner) ||
			macro !== undefined
		)
			return opaque;
		const source = routeSourceOf(handler, true);
		const actionKey =
			method === 'POST' ? action(owner, handler, path) : undefined;
		const parent = visit(inherited);

		return {
			...(actionKey ? { actionKey } : {}),
			application: visit(chain),
			...(source?.kind === 'file'
				? {
						declaredPath: source.declaredPath,
						file: `module:${source.location}` as const
					}
				: {}),
			inherited: parent,
			kind: 'route',
			local: local(route),
			method,
			owner: ordinal(owners, owner),
			path
		};
	});

	return {
		blocks,
		kind: 'captured',
		owners: [...owners.keys()].map((owner) =>
			owner === app ? 'root' : 'plugin'
		),
		registrations,
		schema: 1
	} as const;
};

export const captureRegistrationGraph: (app: unknown) => ElysiaGraph = (
	app
) => {
	try {
		if (!record(app)) return opaque;
		const rows = app['~routes'];

		return Array.isArray(rows) ? snapshot(app, rows) : opaque;
	} catch {
		// A different Elysia representation cannot invalidate a working manifest.
		return opaque;
	}
};

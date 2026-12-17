import { realpathSync } from 'node:fs';
import { readServerSource } from '../serverSource';
import { relative } from 'node:path';
import { importersOf } from '../backendGraph';
import type { HotModuleAnalysis } from './analyze';
import { analyzeSource, isHotManaged } from './plugin';
import {
	managedModulePaths,
	markExportsChanged,
	moduleRecord,
	nextTag,
	refreshComputeWorkers,
	rollback,
	setCurrent
} from './runtime';

/* Applying an edit to a server module (see docs/BACKEND_HMR.md): import the
 * module's next version, make it current, then re-run — as new versions —
 * only the importers whose top-level statements used a changed export while
 * evaluating. Unchanged statements of every re-run module keep their
 * values. Edits are applied one at a time, in the order they arrive. */

export type ServerChangeOutcome =
	| { status: 'applied'; modules: string[]; entry: boolean; ms: number }
	| { status: 'failed'; error: unknown }
	| { status: 'entry' }
	| { status: 'unchanged' }
	| { status: 'unmanaged' };

type ExportMeta = HotModuleAnalysis['exports'];
type Advanced =
	{ ok: true; changed: Set<string> } | { ok: false; error: unknown };
type Pending = { module: string; changed: Set<string> };
type Propagation = {
	modules: string[];
	entryAffected: boolean;
	steps: number;
	/** Exports already passed on as changed through a function that
	 *  reaches a change (module + name), so an import cycle stops. */
	reached: Set<string>;
};

const MAX_PROPAGATION_STEPS = 500;

const realPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const shapeOf = (analysis: HotModuleAnalysis | undefined) =>
	analysis
		? JSON.stringify([
				Object.entries(analysis.exports)
					.map(([name, meta]) => [name, meta.kind])
					.sort(),
				analysis.reexports
			])
		: '';

/** Exports importers must react to: added, removed, changed kind, or whose
 *  declaring statement re-ran in the version just committed. */
const changedExports = (
	before: ExportMeta,
	after: ExportMeta,
	reran: Set<string>
) => {
	const changed = new Set(reran);
	for (const name of new Set([
		...Object.keys(before),
		...Object.keys(after)
	])) {
		const previous = before[name];
		const next = after[name];
		if (!previous || !next || previous.kind !== next.kind)
			changed.add(name);
	}

	return changed;
};

/** True when `importer` used one of `changed` while it evaluated: called a
 *  changed function, or read a changed value. */
const usesChange = (
	importer: HotModuleAnalysis,
	module: string,
	changed: Set<string>
) => {
	const meta = moduleRecord(module)?.meta ?? {};

	return importer.plan.some((entry) =>
		entry.imports.some(([source, name, call]) => {
			if (source !== module) return false;
			if (name !== '*' && !changed.has(name)) return false;
			if (name === '*' && changed.size === 0) return false;

			return call === 1 || meta[name]?.kind !== 'function';
		})
	);
};

/** Exports of `importer` whose code reaches one of `changed` in `module`
 *  — a factory calling a changed factory — though their own text is the
 *  same. Nothing in `importer` re-runs for them (its facade forwards to the
 *  latest code), but a module that called one of them while evaluating
 *  built its value with the old code, and has to re-run. */
const exportsReaching = (
	importer: string,
	analysis: HotModuleAnalysis,
	module: string,
	changed: Set<string>,
	progress: Propagation
) => {
	const reaching = new Set<string>();
	const changedMeta = moduleRecord(module)?.meta ?? {};
	/* A changed function counts when it is called; a changed value (or
	 * class) when it is read. */
	const counts = (imported: string, call: 0 | 1) =>
		imported === '*'
			? changed.size > 0
			: changed.has(imported) &&
				(call === 1 || changedMeta[imported]?.kind !== 'function');
	for (const [name, meta] of Object.entries(analysis.exports)) {
		const reaches = analysis.plan[meta.plan]?.reaches ?? [];
		const key = `${importer}\u0000${name}`;
		if (progress.reached.has(key)) continue;
		if (
			!reaches.some(
				([source, imported, call]) =>
					source === module && counts(imported, call)
			)
		)
			continue;
		progress.reached.add(key);
		reaching.add(name);
	}
	markExportsChanged(importer, reaching);

	return reaching;
};

const importNextVersion = async (path: string) => {
	const namespace: unknown = await import(
		`${path}?absolute-hot=${nextTag(path)}`
	);
	if (typeof namespace !== 'object' || namespace === null)
		throw new Error(`${path} did not evaluate to a module`);

	return Object.fromEntries(Object.entries(namespace));
};

const isMissingFile = (error: unknown) =>
	error instanceof Error && 'code' in error && error.code === 'ENOENT';

const display = (path: string) => relative(process.cwd(), path) || path;

const SLOW_UPDATE_MS = 500;
const SLOWEST_SHOWN = 3;

/** `v:routes` → `routes`; an unnamed statement reads as its position. */
const statementLabel = (id: string) => {
	const name = id.slice(id.indexOf(':') + 1);

	return /^\d+$/.test(name) ? `statement #${name}` : name;
};

/** The statements that took longest in the modules an update re-ran, so a
 *  slow update says where its time went. */
const slowestStatements = (modules: string[]) =>
	modules
		.flatMap((module) =>
			[...(moduleRecord(module)?.lastTimings ?? [])].map(
				([id, duration]) => ({
					duration,
					label: `${display(module)} ${statementLabel(id)}`
				})
			)
		)
		.sort((left, right) => right.duration - left.duration)
		.slice(0, SLOWEST_SHOWN)
		.map(({ label, duration }) => `${label} ${Math.round(duration)}ms`);

const SHOWN_STATEMENTS = 5;

/** Log an in-place re-run of the server entry: how long it took and which
 *  of its statements re-ran (the rest kept their values). */
export const reportEntryUpdate = (entryPath: string, elapsed: number) => {
	const entry = realPath(entryPath);
	const reran = [...(moduleRecord(entry)?.lastTimings.keys() ?? [])].map(
		statementLabel
	);
	const shown = reran.slice(0, SHOWN_STATEMENTS).join(', ');
	const more =
		reran.length > SHOWN_STATEMENTS
			? ` and ${reran.length - SHOWN_STATEMENTS} more`
			: '';
	console.log(
		`[hmr] server: ${display(entry)} updated in ${Math.round(elapsed)}ms${
			reran.length > 0 ? ` (re-ran: ${shown}${more})` : ''
		}`
	);
	if (elapsed >= SLOW_UPDATE_MS)
		console.log(
			`[hmr] server: slowest statements: ${slowestStatements([entry]).join(', ')}`
		);
};

/** Re-evaluate `path` as its next version and make it current. Returns the
 *  exports whose content changed, or the error that rolled it back. */
const advance = async (path: string): Promise<Advanced> => {
	const record = moduleRecord(path);
	const before: ExportMeta = { ...(record?.meta ?? {}) };
	const shapeBefore = shapeOf(record?.analysis);
	// No version ever evaluated: the first load failed (a new file saved
	// broken). Bun keeps that failed load, facade included, and replays its
	// error to every later import, so the facade must load afresh.
	const neverEvaluated = record?.current === undefined;
	try {
		const namespace = await importNextVersion(path);
		setCurrent(path, namespace);
	} catch (error) {
		await rollback(path);

		return { error, ok: false };
	}
	const after = moduleRecord(path);
	// Exports added, removed or changed kind: later importers need the new
	// facade. Existing importers keep theirs, which still forwards to the
	// latest version.
	if (neverEvaluated || shapeOf(after?.analysis) !== shapeBefore)
		delete require.cache[path];

	return {
		changed: changedExports(
			before,
			after?.meta ?? {},
			after?.lastChanged ?? new Set()
		),
		ok: true
	};
};

/* A module whose update failed may have failed on a dependency (a broken
 * import) rather than its own source. Its file is then unchanged when the
 * dependency is fixed, so no edit of its own would retry it: every update
 * that applies retries these, and a retry that applies clears its entry. */
const failedUpdates = () => {
	globalThis.__absoluteHotFailedUpdates ??= new Set();

	return globalThis.__absoluteHotFailedUpdates;
};

const apply = async (
	changedPath: string,
	entryPath: string,
	reloadEntry = true
) => {
	const outcome = await applyOnce(changedPath, entryPath, reloadEntry);
	const path = realPath(changedPath);
	if (outcome.status === 'failed') {
		failedUpdates().add(path);

		return outcome;
	}
	if (outcome.status !== 'applied') return outcome;
	failedUpdates().delete(path);
	await retryFailedUpdates(entryPath, reloadEntry);

	return outcome;
};

const retryFailedUpdates = async (entryPath: string, reloadEntry: boolean) => {
	const waiting = [...failedUpdates()];
	// One after another, so each sees the versions before it.
	await waiting.reduce<Promise<unknown>>(
		(previous, path) =>
			previous.then(async () => {
				const retried = await applyOnce(
					path,
					entryPath,
					reloadEntry,
					true
				);
				if (retried.status !== 'failed') failedUpdates().delete(path);
			}),
		Promise.resolve()
	);
};

const applyOnce = async (
	changedPath: string,
	entryPath: string,
	reloadEntry = true,
	retry = false
): Promise<ServerChangeOutcome> => {
	const path = realPath(changedPath);
	const entry = realPath(entryPath);
	// The server entry has its own watcher, which re-runs it in place.
	if (path === entry) return { status: 'entry' };
	if (!moduleRecord(path) || !isHotManaged(path))
		return { status: 'unmanaged' };
	let source: string;
	try {
		source = readServerSource(path);
	} catch (error) {
		// Atomic saves, deletes and moves can remove a watched module before
		// its queued event runs. Nothing has advanced yet; retain the serving
		// version and let subsequent edits retry through the same queue. A
		// file that is gone is not a failed update -- there is nothing to
		// apply, and its importers change through their own edits -- so it
		// is not reported as one.
		if (isMissingFile(error)) return { status: 'unchanged' };
		reportFailure(path, error);

		return { error, status: 'failed' };
	}
	// Watchers report the same save more than once (atomic renames, the
	// rename-recovery scan): an unchanged source is already applied.
	// A retry re-applies the same source: it failed on a dependency.
	if (!retry && moduleRecord(path)?.source === source)
		return { status: 'unchanged' };
	const analysis = await analyzeSource(path, source);
	if (!analysis.ok) return { status: 'unmanaged' };

	const startedAt = performance.now();
	const first = await advance(path);
	if (!first.ok) {
		// A retry that still fails was already reported, when it first did.
		if (!retry) reportFailure(path, first.error);

		return { error: first.error, status: 'failed' };
	}
	const propagation: Propagation = {
		entryAffected: false,
		modules: [path],
		reached: new Set(),
		steps: 0
	};
	const failure = await propagate(
		[{ changed: first.changed, module: path }],
		entry,
		propagation
	);
	if (failure) return failure;
	const { entryAffected, modules } = propagation;
	if (entryAffected && reloadEntry) {
		const reloaded = await globalThis.__absoluteReloadEntry?.(
			`${display(path)} changed`
		);
		if (reloaded === false)
			return {
				error: new Error('server entry failed to re-run'),
				status: 'failed'
			};
	}
	refreshComputeWorkers();
	const elapsed = Math.round(performance.now() - startedAt);
	const others = modules.slice(1).map(display);
	console.log(
		`[hmr] server: ${display(path)} updated in ${elapsed}ms${
			others.length > 0 || entryAffected
				? ` (also re-ran: ${[...others, ...(entryAffected ? [display(entry)] : [])].join(', ')})`
				: ''
		}`
	);
	if (elapsed >= SLOW_UPDATE_MS)
		console.log(
			`[hmr] server: slowest statements: ${slowestStatements([
				...modules,
				...(entryAffected ? [entry] : [])
			]).join(', ')}`
		);

	return { entry: entryAffected, modules, ms: elapsed, status: 'applied' };
};

/** Walk up from changed modules, re-running (one after another, so each
 *  sees its dependencies' new versions) the importers that used a changed
 *  export while evaluating. */
const propagate = async (
	pending: Pending[],
	entry: string,
	progress: Propagation
): Promise<ServerChangeOutcome | undefined> => {
	const [next, ...rest] = pending;
	if (!next || progress.steps >= MAX_PROPAGATION_STEPS) return undefined;
	if (next.changed.size === 0) return propagate(rest, entry, progress);
	const importers = importersOf(next.module, entry);
	/* Importers whose functions reach the change pass it on, whether or not
	 * they re-run themselves. */
	const reaching = new Map(
		importers.map((importer) => {
			const analysis = moduleRecord(importer)?.analysis;

			return [
				importer,
				analysis
					? exportsReaching(
							importer,
							analysis,
							next.module,
							next.changed,
							progress
						)
					: new Set<string>()
			] as const;
		})
	);
	const affected = importers.filter((importer) => {
		progress.steps += 1;
		const analysis = moduleRecord(importer)?.analysis;
		if (!analysis || !usesChange(analysis, next.module, next.changed))
			return false;
		if (importer !== entry) return true;
		progress.entryAffected = true;

		return false;
	});
	const advanced = await affected.reduce<
		Promise<Pending[] | ServerChangeOutcome>
	>(
		(previous, importer) =>
			previous.then(async (collected) => {
				if (!Array.isArray(collected)) return collected;
				const result = await advance(importer);
				if (!result.ok) {
					reportFailure(importer, result.error);
					failedUpdates().add(importer);

					return { error: result.error, status: 'failed' };
				}
				progress.modules.push(importer);

				return [
					...collected,
					{
						changed: new Set([
							...result.changed,
							...(reaching.get(importer) ?? [])
						]),
						module: importer
					}
				];
			}),
		Promise.resolve([])
	);
	if (!Array.isArray(advanced)) return advanced;
	const passedOn: Pending[] = importers
		.filter(
			(importer) =>
				!affected.includes(importer) &&
				importer !== entry &&
				(reaching.get(importer)?.size ?? 0) > 0
		)
		.map((importer) => ({
			changed: reaching.get(importer) ?? new Set(),
			module: importer
		}));

	return propagate([...rest, ...advanced, ...passedOn], entry, progress);
};

const reportFailure = (path: string, error: unknown) => {
	console.error(
		`[hmr] server: ${display(path)} failed to update; the previous version keeps serving.`
	);
	console.error(error);
};

// One queue for every bundle that applies edits (see `records` in runtime).

const enqueue = <Result>(work: () => Promise<Result>) => {
	const previous = globalThis.__absoluteHotApplyChain ?? Promise.resolve();
	const result = previous.then(work);
	globalThis.__absoluteHotApplyChain = result.catch(() => undefined);

	return result;
};

/** Apply an edit to a server module. Edits apply one at a time. */
export const applyServerChange = (path: string, entryPath: string) =>
	enqueue(() => apply(path, entryPath));

const readSource = (path: string) => {
	try {
		return readServerSource(path);
	} catch {
		return undefined;
	}
};

/** A file the hot runtime does not manage, but its importers do (a React
 *  `.mdx`, which the MDX plugin compiles under a path that names its
 *  content): re-run every importer as a new version, so each imports the
 *  file's new content, and on from there as for any edit. `unmanaged` when
 *  nothing loaded imports it, or an importer is not managed either. */
export const applyImportedFileChange = (path: string, entryPath: string) =>
	enqueue(async (): Promise<ServerChangeOutcome> => {
		const entry = realPath(entryPath);
		const importers = importersOf(realPath(path), entry);
		if (
			importers.length === 0 ||
			importers.some(
				(importer) =>
					importer !== entry &&
					(!moduleRecord(importer) || !isHotManaged(importer))
			)
		)
			return { status: 'unmanaged' };
		const startedAt = performance.now();
		const modules: string[] = [];
		const reran = await importers
			.filter((importer) => importer !== entry)
			.reduce<Promise<ServerChangeOutcome | undefined>>(
				(previous, importer) =>
					previous.then(async (failed) => {
						if (failed) return failed;
						const outcome = await applyOnce(
							importer,
							entryPath,
							true,
							true
						);
						if (outcome.status === 'applied')
							modules.push(...outcome.modules);

						return outcome.status === 'failed'
							? outcome
							: undefined;
					}),
				Promise.resolve(undefined)
			);
		if (reran) return reran;
		const entryImports = importers.includes(entry);
		if (entryImports) {
			const reloaded = await globalThis.__absoluteReloadEntry?.(
				`${display(path)} changed`
			);
			if (reloaded === false)
				return {
					error: new Error('server entry failed to re-run'),
					status: 'failed'
				};
		}
		const elapsed = Math.round(performance.now() - startedAt);
		console.log(
			`[hmr] server: ${display(path)} updated in ${elapsed}ms (re-ran: ${[
				...modules.map(display),
				...(entryImports ? [display(entry)] : [])
			].join(', ')})`
		);

		return {
			entry: entryImports,
			modules,
			ms: elapsed,
			status: 'applied'
		};
	});

/** Before the server entry re-runs for its own edit: apply every module it
 *  imports whose file changed since it was loaded but whose edit never
 *  arrived (a missed or misrouted watcher event). The entry re-runs next
 *  and sees their new versions, so they do not re-run it themselves. */
export const applyStaleModules = (entryPath: string) =>
	enqueue(async () => {
		const entry = realPath(entryPath);
		const stale = managedModulePaths().filter((path) => {
			if (path === entry || !isHotManaged(path)) return false;
			const known = moduleRecord(path)?.source;
			const source = readSource(path);

			return (
				known !== undefined && source !== undefined && source !== known
			);
		});
		// One after another, so each sees the versions before it.
		await stale.reduce<Promise<unknown>>(
			(previous, path) => previous.then(() => apply(path, entry, false)),
			Promise.resolve()
		);
	});

/* Build worker pool — puts the serial, CPU-bound parts of a build
 * (`@vue/compiler-sfc` per SFC, the per-bundle dev sourcemap chain) on
 * Bun `Worker` threads.
 *
 * Shape:
 *   - `Math.max(1, Math.min(availableParallelism(), 8))` workers, capped
 *     by free memory; `ABSOLUTE_BUILD_WORKERS=n` overrides, `0`/`1` runs
 *     every job inline on the main thread (the supported path for
 *     debugging and for environments without worker support — the job
 *     code is identical either way).
 *   - Jobs are `{ kind, payload }` → result (see `types/workerPool.ts`);
 *     failures come back with the worker's stack.
 *   - Workers spawn lazily on the first job and terminate after an idle
 *     timeout, so `absolute dev` does not keep threads alive between
 *     rebuilds. Small batches run inline unless workers are already
 *     warm — an HMR edit of one component never pays a spawn.
 *   - Per-worker busy time is recorded; `ABSOLUTE_DEV_PROFILE=1` prints
 *     utilisation after each burst of work.
 *
 * The worker entry is resolved for both layouts: `src/build/buildWorker.ts`
 * in a source checkout and `dist/build/buildWorker.js` in the published
 * package (see `scripts/build.ts`). */

import { existsSync, readFileSync } from 'node:fs';
import { capacity } from '@absolutejs/compute/budget';
import { createScheduler, ComputeError } from '@absolutejs/compute/scheduler';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MILLISECONDS_IN_A_SECOND } from '../constants';
import { devProfileEnabled } from '../utils/startupTimings';

import type {
	BuildWorkerJobKind,
	BuildWorkerJobs,
	BuildWorkerPool,
	BuildWorkerPoolOptions,
	BuildWorkerPoolStats,
	BuildWorkerRequest,
	BuildWorkerResponse,
	BuildWorkerRunOptions,
	BuildWorkerStats
} from '../../types/workerPool';
import { deserialiseWorkerError, runBuildWorkerJob } from './workerJobs';

const MIN_WORKERS = 1;
const MAX_DEFAULT_WORKERS = 8;
const MAX_OVERRIDE_WORKERS = 64;
/** Each worker loads `typescript` + `@vue/compiler-sfc` (~150 MB); never
 *  spawn more than free memory comfortably covers. */
const WORKER_MEMORY_MIB = 384;
const DEFAULT_IDLE_TIMEOUT_MS = 2_000;
const DEFAULT_MIN_BATCH = 4;
const PACKAGE_WALK_DEPTH = 6;
const PERCENT = 100;
// The compiler already owns the finite batch. Keep queued payloads by reference.
const MAX_BUILD_PENDING = 2_147_483_647;
const OWN_PACKAGE_NAME = '@absolutejs/absolute';

const parseWorkerOverride = (raw: string | undefined) => {
	if (raw === undefined || raw.trim() === '') return undefined;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return undefined;

	return Math.max(0, Math.min(Math.floor(parsed), MAX_OVERRIDE_WORKERS));
};

/** Worker count for this machine: `ABSOLUTE_BUILD_WORKERS` wins; else
 *  `max(1, min(cores, 8))`, reduced when free memory cannot hold that
 *  many compiler instances, with 2 GiB reserved for the main compiler. */
export const resolveBuildWorkerCount = (env = process.env) => {
	const override = parseWorkerOverride(env.ABSOLUTE_BUILD_WORKERS);
	if (override !== undefined) return override;

	return Math.max(
		MIN_WORKERS,
		capacity({
			maxWorkers: MAX_DEFAULT_WORKERS,
			memoryMiB: MAX_DEFAULT_WORKERS * WORKER_MEMORY_MIB,
			processes: 1,
			reserveMiB: 2048,
			workerMiB: WORKER_MEMORY_MIB
		})
	);
};

const isOwnPackageRoot = (dir: string) => {
	const packageFile = join(dir, 'package.json');
	if (!existsSync(packageFile)) return false;
	try {
		const pkg: unknown = JSON.parse(readFileSync(packageFile, 'utf-8'));

		return (
			typeof pkg === 'object' &&
			pkg !== null &&
			'name' in pkg &&
			pkg.name === OWN_PACKAGE_NAME
		);
	} catch {
		return false;
	}
};

const findOwnPackageRoot = (from: string) => {
	let dir = from;
	for (let depth = 0; depth < PACKAGE_WALK_DEPTH; depth++) {
		if (isOwnPackageRoot(dir)) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	return null;
};

/** Absolute path of the worker entry for the running layout, or `null`
 *  when the framework is not on disk in a recognisable shape (e.g.
 *  bundled into a standalone executable) — the pool then runs inline. */
export const resolveBuildWorkerEntry = (fromDir = import.meta.dir) => {
	const root = findOwnPackageRoot(fromDir);
	if (!root) return null;
	const distEntry = join(root, 'dist', 'build', 'buildWorker.js');
	const sourceEntry = join(root, 'src', 'build', 'buildWorker.ts');
	const runningFromDist = fromDir.startsWith(join(root, 'dist'));
	const ordered = runningFromDist
		? [distEntry, sourceEntry]
		: [sourceEntry, distEntry];

	return ordered.find((candidate) => existsSync(candidate)) ?? null;
};

const formatPercent = (ratio: number) => `${Math.round(ratio * PERCENT)}%`;

export const createBuildWorkerPool = (
	options: BuildWorkerPoolOptions = {}
): BuildWorkerPool => {
	const size = options.size ?? resolveBuildWorkerCount();
	const entry =
		options.entry === undefined ? resolveBuildWorkerEntry() : options.entry;
	const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	const minBatch = options.minBatch ?? DEFAULT_MIN_BATCH;
	const enabled = size > 1 && entry !== null;

	const workers: BuildWorkerStats[] = [];
	const create = () =>
		entry && enabled
			? createScheduler<
					Omit<BuildWorkerRequest, 'id'>,
					Exclude<BuildWorkerResponse, { type: 'ready' }>
				>({
					deferClone: true,
					entry: pathToFileURL(entry),
					idleMs: idleTimeoutMs,
					limit: size,
					maxPending: MAX_BUILD_PENDING,
					unrefIdle: true,
					waitForReady: true
				})
			: null;
	let scheduler = create();
	const active = new Set<Promise<unknown>>();
	let broken = false;
	let draining = false;
	let burstStartedAt: number | null = null;
	let burstBusyAtStart = 0;
	let burstWorkAtStart = 0;
	let burstJobsAtStart = 0;
	const burstBusyBySlot = new Map<number, number>();
	let wallMs = 0;
	let workerJobs = 0;
	let inlineJobs = 0;
	const liveBusyMs = () => workers.reduce((sum, w) => sum + w.busyMs, 0);
	const liveWorkMs = () => workers.reduce((sum, w) => sum + w.workMs, 0);
	const runInline = <Kind extends BuildWorkerJobKind>(
		kind: Kind,
		payload: BuildWorkerJobs[Kind]['input']
	) => {
		inlineJobs += 1;

		return runBuildWorkerJob(kind, payload);
	};

	const reportBurst = (elapsedMs: number) => {
		if (!devProfileEnabled) return;
		const busyMs = liveBusyMs() - burstBusyAtStart;
		const workMs = liveWorkMs() - burstWorkAtStart;
		const jobs = workerJobs - burstJobsAtStart;
		const capacityMs = Math.max(1, elapsedMs * size);
		const perWorker = workers
			.map((worker, index) =>
				formatPercent(
					(worker.busyMs - (burstBusyBySlot.get(index) ?? 0)) /
						elapsedMs
				)
			)
			.join(' ');
		console.error(
			`[absolute] build workers: ${size} threads ran ${jobs} jobs in ${(elapsedMs / MILLISECONDS_IN_A_SECOND).toFixed(1)}s wall, ${(busyMs / MILLISECONDS_IN_A_SECOND).toFixed(1)}s busy of which ${(workMs / MILLISECONDS_IN_A_SECOND).toFixed(1)}s in handlers (${formatPercent(busyMs / capacityMs)} utilisation, ${formatPercent(workMs / Math.max(1, busyMs))} of busy time was real work; per worker: ${perWorker})`
		);
	};

	const onBurstStart = () => {
		if (burstStartedAt !== null) return;
		burstStartedAt = performance.now();
		burstBusyAtStart = liveBusyMs();
		burstWorkAtStart = liveWorkMs();
		burstJobsAtStart = workerJobs;
		burstBusyBySlot.clear();
		workers.forEach((worker, index) =>
			burstBusyBySlot.set(index, worker.busyMs)
		);
	};
	const onIdle = () => {
		if (burstStartedAt !== null) {
			const elapsed = performance.now() - burstStartedAt;
			wallMs += elapsed;
			reportBurst(elapsed);
			burstStartedAt = null;
		}
	};
	const isWarm = () => Boolean(scheduler?.stats().workers);
	const shouldUse = (jobCount: number) =>
		enabled && !broken && !draining && (isWarm() || jobCount >= minBatch);

	const enqueue = <Kind extends BuildWorkerJobKind>(
		kind: Kind,
		payload: BuildWorkerJobs[Kind]['input'],
		affinity?: string
	) => {
		if (!scheduler) return runInline(kind, payload);
		onBurstStart();
		const job = scheduler
			.submit(
				{ kind, payload },
				{
					affinity:
						affinity === undefined
							? undefined
							: Number(BigInt(Bun.hash(affinity)) % BigInt(size))
				}
			)
			.then(
				({ reply, worker, busyMs }) => {
					while (workers.length <= worker)
						workers.push({ busyMs: 0, jobs: 0, workMs: 0 });
					const stats = workers[worker];
					if (!stats) throw new Error('Missing worker statistics');
					stats.busyMs += busyMs;
					stats.jobs += 1;
					workerJobs += 1;
					if (!reply.ok) throw deserialiseWorkerError(reply.error);
					stats.workMs += reply.durationMs;

					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- worker results cross an untyped message boundary
					return reply.result as BuildWorkerJobs[Kind]['output'];
				},
				(error: unknown) => {
					// Only startup failure guarantees this job has never been dispatched.
					if (!(
						error instanceof ComputeError &&
						error.code === 'STARTUP'
					))
						throw error;
					broken = true;

					return runInline(kind, payload);
				}
			);
		active.add(job);

		return job.finally(() => {
			active.delete(job);
			if (!active.size) onIdle();
		});
	};
	const run = <Kind extends BuildWorkerJobKind>(
		kind: Kind,
		payload: BuildWorkerJobs[Kind]['input'],
		runOptions: BuildWorkerRunOptions & { inline?: boolean } = {}
	) => {
		if (runOptions.inline || !enabled || broken || draining) {
			return runInline(kind, payload);
		}

		return enqueue(kind, payload, runOptions.affinity);
	};

	const warm = (kind: BuildWorkerJobKind) => {
		if (!enabled || broken || draining) return;

		// One warm job per worker: every worker is idle at spawn and the
		// load takes far longer than the ready-stagger, so each takes
		// exactly one; a stray second one is a memoised no-op.
		for (let index = 0; index < size; index++) {
			enqueue('warm', { kinds: [kind] }, undefined).catch(() => {
				/* a failed warm-up only costs the first real job its load */
			});
		}
	};

	const stats = (): BuildWorkerPoolStats => {
		const busyMs = liveBusyMs();
		const workMs = liveWorkMs();
		const currentBurstMs =
			burstStartedAt === null ? 0 : performance.now() - burstStartedAt;
		const totalWallMs = wallMs + currentBurstMs;
		const capacityMs = size * totalWallMs;

		return {
			busyMs,
			inlineJobs,
			jobs: workerJobs + inlineJobs,
			size,
			utilisation: capacityMs > 0 ? busyMs / capacityMs : 0,
			wallMs: totalWallMs,
			workers: workers.map((worker) => ({ ...worker })),
			workMs
		};
	};

	const shutdown = async () => {
		draining = true;
		try {
			await Promise.allSettled(active);
			await scheduler?.close();
			scheduler = create();
		} finally {
			draining = false;
		}
	};

	return { isWarm, run, shouldUse, shutdown, size, stats, warm };
};

let sharedPool: BuildWorkerPool | undefined;

/** The shared pool's stats; undefined until a build creates the pool. */
export const currentBuildWorkerStats = () => sharedPool?.stats();
/** Process-wide pool sized from the environment. */
export const getBuildWorkerPool = () => {
	sharedPool ??= createBuildWorkerPool();

	return sharedPool;
};
/** Tear down the shared pool (tests, or after changing
 *  `ABSOLUTE_BUILD_WORKERS`); the next `getBuildWorkerPool` re-creates it. */
export const resetBuildWorkerPool = async () => {
	const pool = sharedPool;
	sharedPool = undefined;
	if (pool) await pool.shutdown();
};

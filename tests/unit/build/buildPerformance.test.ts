import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createBuildJournal,
	createBuildLimiter,
	resolveBundlerConcurrency,
	settleBuildPasses
} from '../../../src/build/buildPerformance';

test('bounded work actually overlaps without exceeding its setting', async () => {
	const limit = createBuildLimiter(2);
	let active = 0;
	let peak = 0;
	const result = await settleBuildPasses(
		Array.from({ length: 9 }, (_, i) =>
			limit(async () => {
				peak = Math.max(peak, ++active);
				await Bun.sleep(5);
				active--;

				return i;
			})
		)
	);
	expect(peak).toBe(2);
	expect(result).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('failure drains pending writes before caller can clean up', async () => {
	const limit = createBuildLimiter(1);
	let completed = false;
	await expect(
		settleBuildPasses([
			limit(() => {
				throw new Error('expected');
			}),
			limit(async () => {
				await Bun.sleep(5);
				completed = true;
			})
		])
	).rejects.toThrow('expected');
	expect(completed).toBe(true);
});

test('explicit environment wins; invalid controls fail instead of being ignored', () => {
	expect(resolveBundlerConcurrency(2, { ABSOLUTE_BUILD_BUNDLERS: '1' })).toBe(
		1
	);
	expect(resolveBundlerConcurrency(7, {})).toBe(7);
	for (const value of ['', 'many', '0', '8', '1.5'])
		expect(() =>
			resolveBundlerConcurrency(undefined, {
				ABSOLUTE_BUILD_BUNDLERS: value
			})
		).toThrow();
});

test('journal persists phase start before work finishes, with PID and explicit units', () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-journal-'));
	try {
		const record = createBuildJournal(root, true);
		record({ event: 'phase-start', name: 'test' });
		const directory = join(root, '.absolutejs/diagnostics');
		const line = JSON.parse(
			readFileSync(
				join(
					directory,
					readdirSync(directory)[0] ?? 'missing-evidence'
				),
				'utf8'
			)
		);
		expect(line.pid).toBe(process.pid);
		expect(line.memoryBytes.rss).toBeGreaterThan(0);
		expect(line.processLifetimeMaxRssKiB).toBeGreaterThan(0);
		expect(line.event).toBe('phase-start');
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('independent sampler captures memory while main thread is blocked, then exits', async () => {
	const { withBuildMeasurement } =
		await import('../../../src/build/buildPerformance');
	const root = mkdtempSync(join(tmpdir(), 'absolute-sampler-'));
	try {
		await withBuildMeasurement(root, true, async () => {
			await Bun.sleep(150);
			const until = performance.now() + 350;
			while (performance.now() < until) {
				/* Deliberate blocked event loop. */
			}
		});
		const directory = join(root, '.absolutejs/diagnostics');
		const events = readFileSync(
			join(directory, readdirSync(directory)[0] ?? 'missing-evidence'),
			'utf8'
		)
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
		if (process.platform === 'linux') {
			const samples = events.filter(
				(event) => event.event === 'resource-sample'
			);
			expect(samples.length).toBeGreaterThanOrEqual(3);
			expect(
				samples.every(
					(event) =>
						typeof event.cgroupMemory?.available === 'boolean'
				)
			).toBe(true);
			expect(
				samples.every(
					(event) => event.pid === process.pid && event.rssBytes > 0
				)
			).toBe(true);
		}
		expect(
			events.some((event) => event.event === 'operation-end' && event.ok)
		).toBe(true);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('failed operations retain failure evidence and release the sampler', async () => {
	const { withBuildMeasurement } =
		await import('../../../src/build/buildPerformance');
	const root = mkdtempSync(join(tmpdir(), 'absolute-failure-'));
	try {
		await expect(
			withBuildMeasurement(root, true, async () => {
				await Bun.sleep(150);
				throw new Error('fixture failure');
			})
		).rejects.toThrow('fixture failure');
		const directory = join(root, '.absolutejs/diagnostics');
		const events = readFileSync(
			join(directory, readdirSync(directory)[0] ?? 'missing'),
			'utf8'
		)
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
		expect(
			events.some(
				(event) => event.event === 'operation-end' && event.ok === false
			)
		).toBe(true);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('disabled measurement creates no artifacts', async () => {
	const { withBuildMeasurement } =
		await import('../../../src/build/buildPerformance');
	const root = mkdtempSync(join(tmpdir(), 'absolute-no-profile-'));
	try {
		expect(await withBuildMeasurement(root, false, async () => 42)).toBe(
			42
		);
		expect(readdirSync(root)).toEqual([]);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('sampler attributes a child process to its build', async () => {
	if (process.platform !== 'linux') return;
	const { withBuildMeasurement } =
		await import('../../../src/build/buildPerformance');
	const root = mkdtempSync(join(tmpdir(), 'absolute-child-profile-'));
	let childPid = 0;
	try {
		await withBuildMeasurement(root, true, async () => {
			const child = Bun.spawn(
				[process.execPath, '-e', 'await Bun.sleep(400)'],
				{ stderr: 'ignore', stdout: 'ignore' }
			);
			childPid = child.pid;
			await child.exited;
		});
		const directory = join(root, '.absolutejs/diagnostics');
		const events = readFileSync(
			join(directory, readdirSync(directory)[0] ?? 'missing'),
			'utf8'
		)
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
		expect(
			events.some(
				(event) =>
					event.event === 'resource-sample' &&
					event.descendants.some(
						(child: Record<string, number>) =>
							child.pid === childPid && (child.rssBytes ?? 0) > 0
					)
			)
		).toBe(true);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('memory allowance includes reclaimable cache but respects a finite cgroup', async () => {
	const { availableBuildMemory } =
		await import('../../../src/build/buildPerformance');
	const readText = (path: string) => {
		if (path === '/proc/meminfo') return 'MemAvailable: 4096 kB\n';
		if (path.endsWith('memory.max')) return '3145728';

		return '1048576';
	};
	expect(availableBuildMemory(readText, 1024)).toBe(2097152);
	expect(
		availableBuildMemory(
			(path) =>
				path === '/proc/meminfo' ? 'MemAvailable: 4096 kB\n' : 'max',
			1024
		)
	).toBe(4194304);
	expect(
		availableBuildMemory(() => {
			throw new Error('unavailable');
		}, 1024)
	).toBe(1024);
	expect(
		availableBuildMemory((path) => {
			if (path === '/proc/meminfo') return 'MemAvailable: 4096 kB\n';

			return path.endsWith('memory.max') ? '100' : '101';
		}, 1024)
	).toBe(0);
});

/* cgroups exist only on Linux, and the reader joins their paths with the
 * running system's separator. */
const linuxOnlyPaths = process.platform === 'win32';

test.skipIf(linuxOnlyPaths)(
	'nested cgroup and ancestor headroom both constrain scheduling',
	async () => {
		const { availableBuildMemory } =
			await import('../../../src/build/buildPerformance');
		const files: Record<string, string> = {
			'/proc/meminfo': 'MemAvailable: 8192 kB\n',
			'/proc/self/cgroup': '0::/parent/child\n',
			'/sys/fs/cgroup/memory.current': '0',
			'/sys/fs/cgroup/memory.max': 'max',
			'/sys/fs/cgroup/parent/child/memory.current': '1048576',
			'/sys/fs/cgroup/parent/child/memory.max': '4194304',
			'/sys/fs/cgroup/parent/memory.current': '3145728',
			'/sys/fs/cgroup/parent/memory.max': '5242880'
		};
		expect(availableBuildMemory((path) => files[path] ?? 'max', 1024)).toBe(
			2097152
		);
	}
);

test('compression settings reject invalid limits and respect the environment override', async () => {
	const { resolveCompressionConcurrency } =
		await import('../../../src/build/buildPerformance');
	expect(
		resolveCompressionConcurrency(2, {
			ABSOLUTE_BUILD_COMPRESSION_CONCURRENCY: '1'
		})
	).toBe(1);
	expect(resolveCompressionConcurrency(16, {})).toBe(16);
	for (const value of ['', '0', '17', '1.5', 'many'])
		expect(() =>
			resolveCompressionConcurrency(undefined, {
				ABSOLUTE_BUILD_COMPRESSION_CONCURRENCY: value
			})
		).toThrow();
});

test.skipIf(linuxOnlyPaths)(
	'a container namespace (`0::/`) reads the cgroup root once and finishes',
	async () => {
		const { availableBuildMemory } =
			await import('../../../src/build/buildPerformance');
		const read: string[] = [];
		const files: Record<string, string> = {
			'/proc/meminfo': 'MemAvailable: 8192 kB\n',
			'/proc/self/cgroup': '0::/\n',
			'/sys/fs/cgroup/memory.current': '1048576',
			'/sys/fs/cgroup/memory.max': '4194304'
		};
		const readText = (path: string) => {
			read.push(path);
			if (read.length > 100)
				throw new Error('the cgroup walk did not stop');

			return files[path] ?? 'max';
		};
		expect(availableBuildMemory(readText, 1024)).toBe(3145728);
		expect(read.filter((path) => path.endsWith('memory.max'))).toEqual([
			'/sys/fs/cgroup/memory.max'
		]);
	}
);

test('a membership with a trailing slash still stops at the root', async () => {
	const { availableBuildMemory } =
		await import('../../../src/build/buildPerformance');
	let reads = 0;
	const readText = (path: string) => {
		reads += 1;
		if (reads > 100) throw new Error('the cgroup walk did not stop');
		if (path === '/proc/self/cgroup') return '0::/parent/\n';

		return path === '/proc/meminfo' ? 'MemAvailable: 4096 kB\n' : 'max';
	};
	expect(availableBuildMemory(readText, 1024)).toBe(4194304);
});

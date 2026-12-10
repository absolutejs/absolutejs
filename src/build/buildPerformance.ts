import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { spawn } from 'node:child_process';

const readCgroupHeadroom = (
	group: string,
	readText: (path: string) => string
) => {
	try {
		const limit = Number(readText(join(group, 'memory.max')).trim());
		const used = Number(readText(join(group, 'memory.current')).trim());
		if (
			!Number.isFinite(limit) ||
			!Number.isFinite(used) ||
			limit < 0 ||
			used < 0
		)
			return undefined;

		return Math.max(0, limit - used);
	} catch {
		return undefined;
	}
};

/** Available memory is a scheduling hint, never a hard allocation limit. */
export const availableBuildMemory = (
	readText = (path: string) => readFileSync(path, 'utf8'),
	fallbackBytes = freemem()
) => {
	let available = fallbackBytes;
	try {
		const match = readText('/proc/meminfo').match(
			/^MemAvailable:\s+(\d+)\s+kB$/m
		);
		if (match?.[1]) available = Number(match[1]) * 1024;
	} catch {
		/* Portable fallback when Linux MemAvailable is unavailable. */
	}
	const cgroupRoot = '/sys/fs/cgroup';
	let group = cgroupRoot;
	try {
		const membership =
			readText('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1];
		/* resolve, not join: a container's own namespace reads `0::/`, and
		 * join keeps its trailing slash ("/sys/fs/cgroup/"), which never
		 * equals the root the walk below stops at. */
		if (membership && !membership.split('/').includes('..'))
			group = resolvePath(join(cgroupRoot, membership));
	} catch {
		/* A cgroup namespace can expose only its mount root. */
	}
	while (true) {
		const headroom = readCgroupHeadroom(group, readText);
		if (headroom !== undefined) available = Math.min(available, headroom);
		const parent = dirname(group);
		/* Up to the root and no further, whatever the path looked like:
		 * past `/`, dirname returns `/` forever. */
		if (group === cgroupRoot || parent === group) break;
		group = parent;
	}

	return available;
};

export const createBuildJournal = (root: string, enabled: boolean) => {
	const started = performance.now();
	const runId = `${Date.now()}-${process.pid}-${crypto.randomUUID()}`;
	const directory = join(root, '.absolutejs', 'diagnostics');
	if (enabled) mkdirSync(directory, { mode: 0o700, recursive: true });
	const file = join(directory, `build-${runId}.jsonl`);
	const record = (event: Record<string, unknown>) => {
		if (!enabled) return;
		appendFileSync(
			file,
			`${JSON.stringify({
				...event,
				availableMemoryBytes: availableBuildMemory(),
				cpuMicroseconds: process.cpuUsage(),
				elapsedMs: performance.now() - started,
				memoryBytes: process.memoryUsage(),
				pid: process.pid,
				processLifetimeMaxRssKiB: process.resourceUsage().maxRSS,
				runId,
				systemLoadAverage: loadavg(),
				timestamp: new Date().toISOString(),
				version: 1
			})}\n`,
			{ mode: 0o600 }
		);
	};

	return Object.assign(record, { file, runId });
};
export const createBuildLimiter = (concurrency: number) => {
	if (!Number.isInteger(concurrency) || concurrency < 1)
		throw new Error('Invalid build concurrency');
	let active = 0;
	const queue: Array<() => void> = [];

	return async <T>(run: () => Promise<T> | T) => {
		if (active >= concurrency)
			await new Promise<void>((resolve) => queue.push(resolve));
		else active++;
		try {
			return await run();
		} finally {
			const next = queue.shift();
			if (next) next();
			else active--;
		}
	};
};
export const resolveBundlerConcurrency = (
	configured?: number,
	environment = process.env
) => {
	const raw = environment.ABSOLUTE_BUILD_BUNDLERS;
	const override = raw === undefined ? configured : Number(raw);
	if (override !== undefined) {
		if (!Number.isInteger(override) || override < 1 || override > 7)
			throw new Error(
				'Build bundler concurrency must be an integer from 1 to 7'
			);

		return override;
	}

	return Math.max(
		1,
		Math.min(
			availableParallelism(),
			3,
			Math.floor(availableBuildMemory() / (2 * 1024 ** 3))
		)
	);
};
export const resolveCompressionConcurrency = (
	configured?: number,
	environment = process.env
) => {
	const raw = environment.ABSOLUTE_BUILD_COMPRESSION_CONCURRENCY;
	const override = raw === undefined ? configured : Number(raw);
	if (override !== undefined) {
		if (!Number.isInteger(override) || override < 1 || override > 16)
			throw new Error(
				'Build compression concurrency must be an integer from 1 to 16'
			);

		return override;
	}

	return Math.max(
		1,
		Math.min(
			availableParallelism(),
			4,
			Math.floor(availableBuildMemory() / (128 * 1024 ** 2))
		)
	);
};

export const settleBuildPasses = async <T>(passes: readonly Promise<T>[]) => {
	const results = await Promise.allSettled(passes);
	const failure = results.find((result) => result.status === 'rejected');
	if (failure?.status === 'rejected') throw failure.reason;

	return results.map((result) => {
		if (result.status === 'rejected') throw result.reason;

		return result.value;
	});
};

/** Separate process: sampling continues while the compiler's JS thread is blocked.
 * Linux /proc reports the whole process, including Bun worker threads. It does
 * also enumerates children. Tree RSS is a sum and can double-count shared pages;
 * sampled RSS is a lower bound on the peak.
 */
const monitorSource = String.raw`
const fs = require('node:fs');
const pid = Number(process.argv[1]);
const output = process.argv[2];
const runId = process.argv[3];
const failed = (stage, error) => {
 try { fs.appendFileSync(output, JSON.stringify({version:1,runId,event:'monitor-error',pid,stage,code:typeof error?.code === 'string' ? error.code : 'UNKNOWN',timestamp:new Date().toISOString()}) + '\n', {mode:384}); } catch {}
 process.exit(1);
};
const identity = () => fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[19];
let original;
try { original = identity(); } catch (error) { failed('identity', error); }
const cgroupMemory = () => {
 try {
  const membership = fs.readFileSync('/proc/' + pid + '/cgroup', 'utf8').match(/^0::(.*)$/m)?.[1];
  if (membership === undefined || membership.split('/').includes('..')) return {available:false};
  const group = require('node:path').join('/sys/fs/cgroup', membership);
  const read = name => fs.readFileSync(group + '/' + name, 'utf8').trim();
  const pairs = text => Object.fromEntries(text.split('\n').map(line => line.split(/\s+/)));
  const stat = pairs(read('memory.stat'));
  const events = pairs(read('memory.events'));
  const limit = read('memory.max');
  return {available:true,currentBytes:Number(read('memory.current')),peakBytes:Number(read('memory.peak')),
   limitBytes:limit === 'max' ? null : Number(limit),anonymousBytes:Number(stat.anon),
   fileBytes:Number(stat.file),kernelBytes:Number(stat.kernel),sharedBytes:Number(stat.shmem),
   fileMappedBytes:Number(stat.file_mapped),slabReclaimableBytes:Number(stat.slab_reclaimable),
   maxEvents:Number(events.max),oomEvents:Number(events.oom),oomKillEvents:Number(events.oom_kill)};
 } catch (error) { return {available:false,code:typeof error?.code === 'string' ? error.code : 'UNKNOWN'}; }
};
const sample = () => {
 try {
  if (identity() !== original) process.exit(0);
  const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
  const kib = (key) => Number(status.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'))?.[1] ?? 0);
  const descendants = [];
  const visited = new Set([pid]);
  const walk = (parent) => {
   let children;
   try { children = fs.readFileSync('/proc/' + parent + '/task/' + parent + '/children', 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); } catch { return; }
   for (const child of children) {
    if (child === process.pid || visited.has(child)) continue;
    visited.add(child);
    try {
     const childStatus = fs.readFileSync('/proc/' + child + '/status', 'utf8');
     descendants.push({pid:child,rssBytes:Number(childStatus.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0)*1024});
     walk(child);
    } catch { /* Child exited between enumeration and sampling. */ }
   }
  };
  walk(pid);
  fs.appendFileSync(output, JSON.stringify({version:1,runId,event:'resource-sample',pid,cgroupMemory:cgroupMemory(),timestamp:new Date().toISOString(),rssBytes:kib('VmRSS')*1024,processLifetimePeakRssBytes:kib('VmHWM')*1024,descendants,processTreeRssSumBytes:kib('VmRSS')*1024+descendants.reduce((sum,child)=>sum+child.rssBytes,0)}) + '\n', {mode:384});
 } catch (error) { failed('sample', error); }
};
sample();
const timer = setInterval(sample, 100);
process.stdin.resume();
process.stdin.on('end', () => { sample(); clearInterval(timer); process.exit(0); });
`;

export const withBuildMeasurement = async <T>(
	root: string,
	enabled: boolean,
	run: () => Promise<T>
) => {
	const journal = createBuildJournal(root, enabled);
	journal({
		bunVersion: Bun.version,
		event: 'operation-start',
		sampling:
			process.platform === 'linux'
				? 'independent-process-100ms'
				: 'boundary-only'
	});
	const monitor =
		enabled && process.platform === 'linux'
			? spawn(
					process.execPath,
					[
						'-e',
						monitorSource,
						String(process.pid),
						journal.file,
						journal.runId
					],
					{ stdio: ['pipe', 'ignore', 'ignore'] }
				)
			: undefined;
	let stoppingMonitor = false;
	const exited = monitor
		? new Promise<void>((resolve) =>
				monitor.once('close', (exitCode, signal) => {
					journal({
						event: 'monitor-exit',
						exitCode,
						premature: !stoppingMonitor,
						signal
					});
					resolve();
				})
			)
		: Promise.resolve();
	monitor?.on('error', () => journal({ event: 'monitor-unavailable' }));
	const stopMonitor = async () => {
		if (!monitor) return;
		stoppingMonitor = true;
		monitor.stdin?.end();
		const timeout = setTimeout(() => monitor.kill(), 1000);
		await exited;
		clearTimeout(timeout);
	};
	const onExit = (code: number) =>
		journal({ complete: false, event: 'operation-exit', exitCode: code });
	if (enabled) process.once('exit', onExit);
	try {
		const result = await run();
		journal({ event: 'operation-end', ok: true });

		return result;
	} catch (error) {
		journal({ event: 'operation-end', ok: false });
		throw error;
	} finally {
		process.removeListener('exit', onExit);
		await stopMonitor();
	}
};

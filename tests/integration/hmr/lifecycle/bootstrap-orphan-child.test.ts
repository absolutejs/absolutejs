import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lockPathForBuildDirectory } from '../../../../src/utils/buildDirectoryLock';
import { getAvailablePort } from '../../../helpers/ports';

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..', '..');
const serverEntry = resolve(PROJECT_ROOT, 'example/server.ts');
const configPath = resolve(PROJECT_ROOT, 'example/absolute.config.ts');
const serverBootstrap = resolve(PROJECT_ROOT, 'src/dev/serverBootstrap.ts');
const lockPath = lockPathForBuildDirectory(
	resolve(PROJECT_ROOT, 'example/build')
);

let parent: ReturnType<typeof Bun.spawn> | undefined;
let childPid: number | undefined;

const pidAlive = (pid: number) => {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
};

afterEach(async () => {
	if (parent) {
		parent.kill('SIGKILL');
		await parent.exited.catch(() => undefined);
		parent = undefined;
	}
	if (childPid !== undefined && pidAlive(childPid)) {
		process.kill(childPid, 'SIGKILL');
	}
	childPid = undefined;
});

/* A parent that starts the dev bootstrap the way tests/helpers/devServer.ts
 * does — directly, with none of the preloads `absolute dev` passes — prints
 * the child's pid, then waits. */
const PARENT_SCRIPT = `
const child = Bun.spawn([process.execPath, '--no-clear-screen', process.env.BOOTSTRAP], {
	env: process.env,
	stderr: 'ignore',
	stdout: 'ignore'
});
console.log('child ' + child.pid);
setInterval(() => {}, 1000);
`;

const readChildPid = async (stdout: ReadableStream<Uint8Array>) => {
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	while (!buffer.includes('\n')) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
	}
	reader.releaseLock();
	const match = /child (\d+)/.exec(buffer);

	return match ? Number(match[1]) : undefined;
};

const waitForServer = async (url: string, deadlineMs: number) => {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(1_000)
		}).catch(() => null);
		if (response) return true;
		await Bun.sleep(250);
	}

	return false;
};

/* Seen on a maintainer's machine: a dev server a test helper had started
 * was still running half an hour after the test process was gone,
 * reparented to init and holding example/build's lock, so every later dev
 * server timed out waiting for it. The parent-death watchdog then lived only
 * in a preload that `absolute dev` passes, which a directly spawned bootstrap
 * never got. It runs from the bootstrap now (src/dev/parentWatchdog.ts). */
describe('a dev bootstrap started without the CLI does not outlive its parent', () => {
	test(
		'kill -9 the parent → the child exits and releases the build lock',
		async () => {
			const port = await getAvailablePort();
			const spawnedParent = Bun.spawn(
				[process.execPath, '-e', PARENT_SCRIPT],
				{
					cwd: PROJECT_ROOT,
					env: {
						...process.env,
						ABSOLUTE_CONFIG: configPath,
						ABSOLUTE_SERVER_ENTRY: serverEntry,
						BOOTSTRAP: serverBootstrap,
						FORCE_COLOR: '0',
						NODE_ENV: 'development',
						PORT: String(port),
						TELEMETRY_OFF: '1'
					},
					stderr: 'pipe',
					stdout: 'pipe'
				}
			);
			parent = spawnedParent;

			childPid = await readChildPid(
				spawnedParent.stdout as ReadableStream<Uint8Array>
			);
			if (childPid === undefined) {
				throw new Error('the parent did not report its child');
			}
			expect(
				await waitForServer(`http://localhost:${port}/`, 90_000)
			).toBe(true);
			expect(pidAlive(childPid)).toBe(true);

			spawnedParent.kill('SIGKILL');
			await spawnedParent.exited;

			// The watchdog polls every second; give it a few cycles.
			const deadline = Date.now() + 8_000;
			while (pidAlive(childPid) && Date.now() < deadline) {
				await Bun.sleep(250);
			}
			expect(pidAlive(childPid)).toBe(false);

			const holder = existsSync(lockPath)
				? JSON.parse(readFileSync(lockPath, 'utf-8')).pid
				: undefined;
			expect(holder).not.toBe(childPid);
		},
		{ timeout: 120_000 }
	);
});

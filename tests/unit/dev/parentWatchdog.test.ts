import { describe, expect, test } from 'bun:test';
import { watchParentProcess } from '../../../src/dev/parentWatchdog';

describe('watchParentProcess', () => {
	test('reports the original parent once its id changes', async () => {
		let parentPid = 4242;
		const gone: number[] = [];
		const stop = watchParentProcess({
			intervalMs: 5,
			onParentGone: (initial) => gone.push(initial),
			readParentPid: () => parentPid
		});
		await Bun.sleep(25);
		expect(gone).toEqual([]);

		parentPid = 1;
		await Bun.sleep(25);
		expect(gone).toEqual([4242]);

		// It stops after reporting, rather than reporting on every tick.
		await Bun.sleep(25);
		expect(gone).toEqual([4242]);
		stop();
	});

	test('stops watching when asked', async () => {
		let parentPid = 7;
		const gone: number[] = [];
		const stop = watchParentProcess({
			intervalMs: 5,
			onParentGone: (initial) => gone.push(initial),
			readParentPid: () => parentPid
		});
		stop();
		parentPid = 1;
		await Bun.sleep(25);
		expect(gone).toEqual([]);
	});
});

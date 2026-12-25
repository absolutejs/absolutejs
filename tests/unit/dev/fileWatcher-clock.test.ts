import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHMRState } from '../../../src/dev/clientManager';
import { addFileWatchers } from '../../../src/dev/fileWatcher';

test('atomic-save recovery survives wall time moving behind file timestamps', async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-clock-watch-'));
	const source = join(root, 'page.tsx');
	await writeFile(source, 'export const value = 1;');
	const state = createHMRState({ reactDirectory: root });
	const changes: string[] = [];
	const realNow = Date.now.bind(Date);
	const clock = spyOn(Date, 'now').mockImplementation(() => realNow() - 5000);
	try {
		addFileWatchers(state, [root], (path) => changes.push(path));
		// Only a temp-file event is delivered: recovery must find the source
		// by scanning, without relying on a direct event for the destination.
		await writeFile(join(root, 'page.tsx.tmp'), 'temporary save');
		const deadline = performance.now() + 2000;
		// The watcher reports paths forward-slashed on every platform.
		const watched = source.replaceAll('\\', '/');
		while (!changes.includes(watched) && performance.now() < deadline)
			await Bun.sleep(20);
		expect(changes).toContain(watched);
	} finally {
		clock.mockRestore();
		for (const watcher of state.watchers) watcher.close();
		await Bun.sleep(120);
		await rm(root, { force: true, recursive: true });
	}
});

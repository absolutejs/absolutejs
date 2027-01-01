import { expect, test } from 'bun:test';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAotPair } from '../../../src/cli/compileAot';
import { validateCommandFlags } from '../../../src/cli/usage';

test('compile exposes separate choices for JIT and experimental native compilation', () => {
	for (const flag of ['--jit', '--aot'])
		expect(validateCommandFlags('compile', [flag, 'server.ts'])).toBeNull();
	expect(
		validateCommandFlags('compile', ['--aot', '--jit'])?.message
	).toContain('either');
});

test('a failed shared compilation preserves both old artifacts and their manifest', async () => {
	const root = await mkdtemp(join(tmpdir(), 'aot-test-'));
	try {
		const file = join(root, 'site');
		const paths = [file, `${file}.aot`, `${file}.aot.json`];
		for (const path of paths) await writeFile(path, 'old');
		const calls: boolean[] = [];
		const output = await buildAotPair(
			file,
			async ({ outfile, runtime, aot }) => {
				expect(aot).toBe(true);
				calls.push(runtime);
				await writeFile(outfile, 'candidate');

				return { logs: [], outputs: [], success: runtime };
			}
		);
		expect(calls).toEqual([true, false]);
		expect(output.success).toBe(false);
		expect(await readdir(root)).toHaveLength(3);
		for (const path of paths)
			expect(await readFile(path, 'utf8')).toBe('old');
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('AOT page imports resolve only the compiled path and allow a cache buster', async () => {
	const { importServerPage } = await import(
		'../../../src/core/importServerPage'
	);
	const key = Symbol.for('absolutejs.aot.pages');
	const previous: unknown = Reflect.get(globalThis, key);
	const page: { default: string } = { default: 'page' };
	Reflect.set(
		globalThis,
		key,
		new Map([['/build/entry.js', async () => page]])
	);
	try {
		expect(await importServerPage('/build/entry.js?t=123')).toBe(page);
		await expect(importServerPage('/build/missing.js')).rejects.toThrow(
			'missing from the compiled AOT manifest'
		);
	} finally {
		if (previous === undefined) Reflect.deleteProperty(globalThis, key);
		else Reflect.set(globalThis, key, previous);
	}
});

test('only Compute pools add an AOT process entry with static worker imports', async () => {
	const { computeWorkerEntry } = await import('../../../src/cli/serverAot');
	const id = 'a'.repeat(24);
	const server = '/dist/server.ts';
	const task: Record<string, string> = { [`${id}.mjs`]: 'task' };
	expect(computeWorkerEntry('/dist', {}, server)).toBeUndefined();
	expect(computeWorkerEntry('/dist', task, server)).toBeUndefined();
	const name = `${id}/thread.js`;
	const entry = computeWorkerEntry(
		'/dist',
		{ ...task, [name]: 'worker' },
		server
	);
	expect(entry).toContain(`case ${JSON.stringify(name)}`);
	expect(entry).toContain(
		JSON.stringify(join('/dist', '.absolute-compute/server', name))
	);
	expect(entry).not.toContain('import(worker)');
});

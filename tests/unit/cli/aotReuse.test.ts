import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	orderAotManifest,
	prepareAotPages,
	startAotReuse
} from '../../../src/cli/aotReuse';
import { buildAotPair } from '../../../src/cli/compileAot';
import { validateCommandFlags } from '../../../src/cli/usage';

test('reuse requires explicit AOT and a key path', () => {
	expect(
		validateCommandFlags('compile', ['--aot-reuse-key', 'key'])?.message
	).toContain('--aot');
	expect(
		validateCommandFlags('compile', ['--aot', '--aot-reuse-key'])
	).not.toBeNull();
	expect(
		validateCommandFlags('compile', ['--aot', '--aot-reuse-key', 'key'])
	).toBeNull();
});

const newKey = () =>
	generateKeyPairSync('ed25519').privateKey.export({
		format: 'pem',
		type: 'pkcs8'
	});

test('signed hits avoid both builds and reject stale or tampered pairs', async () => {
	const previous = process.cwd();
	const temp = mkdtempSync(join(tmpdir(), 'aot-reuse-'));
	const root = join(temp, 'app');
	const dist = join(root, 'dist');
	const key = join(temp, 'test.pem');
	const outfile = join(root, 'server');
	const compiler = join(root, 'node_modules/tool.js');
	const entrypoint = join(dist, '_compile_entrypoint.ts');
	const payload = join(temp, 'payload');
	const options: Parameters<typeof startAotReuse>[0] = {
		compiler,
		dist,
		entry: 'entry.ts',
		key,
		outfile
	};
	const inputs = [
		'entry.ts',
		'absolute.config.ts',
		'node_modules/tool.js',
		'bun.lock',
		'dist/chunk.js',
		'sourcemaps/private.map',
		'native.node'
	];
	const prepare = async (aotAllowCodeFromDisk = false) =>
		startAotReuse({ ...options, aotAllowCodeFromDisk })(
			entrypoint,
			payload,
			{},
			[join(root, 'native.node')]
		);
	let calls = 0;
	const build = async ({ outfile: path }: { outfile: string }) => {
		calls++;
		writeFileSync(path, 'binary', { mode: 0o700 });

		return { logs: [], outputs: [], success: true };
	};
	try {
		mkdirSync(root);
		process.chdir(root);
		for (const path of [dist, payload, 'node_modules', 'sourcemaps'])
			mkdirSync(path);
		writeFileSync(key, newKey());
		writeFileSync(entrypoint, 'const RUNTIME_BUILD_ID = "1";');
		const asset = join(payload, 'asset-0.bin');
		for (const file of [...inputs, asset]) writeFileSync(file, 'original');
		await buildAotPair(outfile, build, await prepare());
		writeFileSync(entrypoint, 'const RUNTIME_BUILD_ID = "2";');
		await buildAotPair(outfile, build, await prepare());
		expect(calls).toBe(2);
		expect(await (await prepare(true)).hit()).toBe(false);
		const prior = process.env.ABSOLUTE_REUSE_TEST_VALUE;
		try {
			process.env.ABSOLUTE_REUSE_TEST_VALUE = 'new';
			expect(await (await prepare()).hit()).toBe(false);
		} finally {
			if (prior === undefined)
				delete process.env.ABSOLUTE_REUSE_TEST_VALUE;
			else process.env.ABSOLUTE_REUSE_TEST_VALUE = prior;
		}
		const signature = `${outfile}.aot.receipt.sig`;
		for (const path of [
			...inputs,
			asset,
			entrypoint,
			signature,
			outfile,
			`${outfile}.aot`,
			`${outfile}.aot.json`,
			key
		]) {
			const saved = readFileSync(path);
			writeFileSync(path, path === key ? newKey() : 'changed');
			expect(await (await prepare()).hit()).toBe(false);
			writeFileSync(path, saved);
		}
		if (process.platform !== 'win32') {
			chmodSync(outfile, 0o600);
			expect(await (await prepare()).hit()).toBe(false);
			chmodSync(outfile, 0o700);
		}
		const changed = await startAotReuse(options)(
			entrypoint,
			payload,
			{ mode: 'different' },
			[]
		);
		expect(await changed.hit()).toBe(false);
		const pending = await prepare();
		writeFileSync(asset, 'changed');
		await expect(pending.record([])).rejects.toThrow('inputs changed');
		rmSync(signature);
		await buildAotPair(outfile, build, await prepare());
		expect(calls).toBe(4);
		expect(await (await prepare()).hit()).toBe(true);
		expect(() => startAotReuse({ ...options, key: compiler })).toThrow(
			'outside'
		);
		if (process.platform !== 'win32') {
			symlinkSync(temp, 'outside');
			expect(() => startAotReuse(options)).toThrow('linked');
		}
	} finally {
		process.chdir(previous);
		rmSync(temp, { force: true, recursive: true });
	}
}, 30000);

test('manifest order does not depend on which page compiler finished first', () => {
	const directory = mkdtempSync(join(tmpdir(), 'ordered-manifest-'));
	const file = join(directory, 'manifest.json');
	try {
		writeFileSync(file, JSON.stringify({ HTML: 'html', Vue: 'vue' }));
		orderAotManifest(directory);
		const first = readFileSync(file, 'utf8');
		writeFileSync(file, JSON.stringify({ HTML: 'html', Vue: 'vue' }));
		orderAotManifest(directory);
		expect(readFileSync(file, 'utf8')).toBe(first);
		expect(JSON.parse(first)).toEqual({ HTML: 'html', Vue: 'vue' });
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

test('static AOT reuse drops only the generated clock for pages without timed revalidation', () => {
	const root = mkdtempSync(join(tmpdir(), 'aot-pages-'));
	try {
		const dir = join(root, '_prerendered');
		mkdirSync(dir);
		const page = join(dir, 'index.html');
		const meta = join(dir, 'index.meta');
		const keep = [
			page,
			join(dir, 'index.tags'),
			join(dir, 'other.meta'),
			join(root, 'other.meta')
		];
		for (const path of [...keep, meta]) writeFileSync(path, 'fixture');
		prepareAotPages(root, [page], 30);
		expect(existsSync(meta)).toBe(true);
		prepareAotPages(root, [
			page,
			join(root, 'other.html'),
			join(dir, 'index.tags')
		]);
		expect(existsSync(meta)).toBe(false);
		for (const path of keep)
			expect(readFileSync(path, 'utf8')).toBe('fixture');
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

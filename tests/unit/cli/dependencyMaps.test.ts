import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
	mkdtempSync,
	symlinkSync,
	writeFileSync,
	rmSync,
	readFileSync,
	existsSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	dependencyMaps,
	resolveStack,
	verifyDependencyMaps
} from '../../../src/cli/dependencyMaps';
import { validateCommandFlags } from '../../../src/cli/usage';

const keys = () =>
	generateKeyPairSync('ed25519', {
		privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
		publicKeyEncoding: { format: 'pem', type: 'spki' }
	});
const fixture = () => {
	const dir = mkdtempSync(join(tmpdir(), 'absolute-maps-'));
	const directory = join(dir, 'diagnostics');
	const binary = join(dir, 'site');
	const signingKey = join(dir, 'key');
	const trusted = join(dir, 'trusted');
	const file = join(dir, 'dependency.map');
	const pair = keys();
	writeFileSync(binary, 'site');
	writeFileSync(signingKey, pair.privateKey, { mode: 0o600 });
	writeFileSync(trusted, pair.publicKey);
	const options: Parameters<typeof dependencyMaps>[0] = {
		directory,
		signingKey
	};
	const output = join(dir, 'dist');
	const maps = dependencyMaps(options, output);

	return {
		binary,
		directory,
		file,
		maps,
		options,
		output,
		trusted,
		cleanup: () => rmSync(dir, { force: true, recursive: true }),
		verify: () => verifyDependencyMaps(directory, binary, trusted)
	};
};

test('JIT map options are paired and cannot silently run under AOT', () => {
	const flags = ['--private-dependency-maps', 'dir', '--signing-key', 'key'];
	expect(validateCommandFlags('compile', flags)).toBeNull();
	expect(validateCommandFlags('compile', flags.slice(0, 2))).not.toBeNull();
	expect(validateCommandFlags('compile', flags.slice(2))).not.toBeNull();
	expect(validateCommandFlags('compile', ['--aot', ...flags])).not.toBeNull();
});

test('only dependency maps move and offline frames preserve generated coordinates', async () => {
	const f = fixture();
	try {
		const name = 'node_modules/@org/foo/dist/file.js.map';
		const data = JSON.stringify({
			mappings: 'AAAA',
			names: [],
			sources: ['../src/source.ts'],
			version: 3
		});
		writeFileSync(f.file, 'opaque');
		expect(f.maps.collect(name, f.file)).toBe(false);
		writeFileSync(f.file, data);
		expect(f.maps.collect('public/app.js.map', f.file)).toBe(false);
		expect(f.maps.collect('node_modules/a/data.json', f.file)).toBe(false);
		expect(f.maps.collect(name, f.file)).toBe(true);
		expect(await f.maps.finish(f.binary, 'linux')).toBe(1);
		const files = await f.verify();
		expect(await files.get(name)?.text()).toBe(data);
		for (const path of [
			'/tmp/site/node_modules/@org/foo/dist/file.js',
			'C:\\tmp\\node_modules\\@org\\foo\\dist\\file.js'
		]) {
			const frame = `    at call (${path}:1:1)`;
			expect(await resolveStack(`${frame}\nother`, files)).toBe(
				`${frame} => node_modules/@org/foo/src/source.ts:1:1\nother`
			);
		}
		expect(await resolveStack('at /other.js:2:7', files)).toBe(
			'at /other.js:2:7'
		);
		expect(() => dependencyMaps(f.options, f.output)).toThrow(
			'new private'
		);
	} finally {
		f.cleanup();
	}
});

test('reject a different executable, key, changed proof, corrupt or missing archive', async () => {
	const f = fixture();
	try {
		await f.maps.finish(f.binary, 'linux');
		expect((await f.verify()).size).toBe(0);
		for (const [file, reason] of [
			[f.binary, 'executable'],
			[join(f.directory, 'receipt.json'), 'signature'],
			[join(f.directory, 'receipt.sig'), 'signature'],
			[join(f.directory, 'dependency-maps.tar.gz'), 'archive']
		] as const) {
			const bytes = readFileSync(file);
			writeFileSync(file, 'corrupt');
			await expect(f.verify()).rejects.toThrow(reason);
			writeFileSync(file, bytes);
		}
		const trusted = readFileSync(f.trusted);
		writeFileSync(f.trusted, keys().publicKey);
		await expect(f.verify()).rejects.toThrow('signature');
		writeFileSync(f.trusted, trusted);
		rmSync(join(f.directory, 'dependency-maps.tar.gz'));
		await expect(f.verify()).rejects.toThrow();
	} finally {
		f.cleanup();
	}
});

test('refuse project paths and clean up an incomplete receipt', async () => {
	const f = fixture();
	try {
		expect(() =>
			dependencyMaps(
				{ ...f.options, directory: 'inside-project' },
				f.output
			)
		).toThrow('outside');
		rmSync(f.binary);
		await expect(f.maps.finish(f.binary, 'linux')).rejects.toThrow();
		expect(existsSync(f.directory)).toBe(false);
	} finally {
		f.cleanup();
	}
});

test('a diagnostics collision cannot replace an existing executable', async () => {
	const f = fixture();
	try {
		writeFileSync(f.options.directory, 'prior diagnostics');
		await expect(
			f.maps.build(f.binary, 'linux', async (path) => {
				writeFileSync(path, 'replacement');

				return { logs: [], outputs: [], success: true };
			})
		).rejects.toThrow();
		expect(readFileSync(f.binary, 'utf8')).toBe('site');
		expect(readFileSync(f.options.directory, 'utf8')).toBe(
			'prior diagnostics'
		);
	} finally {
		f.cleanup();
	}
});

test('an output through a directory alias cannot overwrite the signing key', async () => {
	const f = fixture();
	try {
		const parent = dirname(f.binary);
		const alias = join(parent, 'alias');
		symlinkSync(parent, alias, 'junction');
		const key = readFileSync(f.options.signingKey);
		await expect(
			f.maps.build(join(alias, 'key'), 'linux', async () => {
				throw new Error('unexpected compile');
			})
		).rejects.toThrow('signing key paths');
		expect(readFileSync(f.options.signingKey)).toEqual(key);
	} finally {
		f.cleanup();
	}
});

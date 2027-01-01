import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Elysia } from 'elysia';
import {
	acceptedEncodings,
	createPrecompressedPlugin,
	writePrecompressedAssets
} from '../../../src/core/precompressed';

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

const SCRIPT = `export const answer = ${JSON.stringify('lorem ipsum '.repeat(400))};\n`;

const buildDir = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-precompressed-'));
	roots.push(root);
	await mkdir(join(root, 'react', 'vendor'), { recursive: true });
	await mkdir(join(root, '.absolutejs', 'generated'), { recursive: true });
	await writeFile(join(root, 'react', 'vendor', 'react.js'), SCRIPT);
	await writeFile(
		join(root, '.absolutejs', 'generated', 'Page.a1b2c3d4.js'),
		SCRIPT
	);
	await writeFile(join(root, 'tiny.css'), 'a{color:red}');
	await writeFile(join(root, 'photo.png'), new Uint8Array(4096).fill(7));

	return root;
};

describe('acceptedEncodings', () => {
	test('prefers brotli, falls back to gzip, honours q=0', () => {
		expect(
			acceptedEncodings('gzip, deflate, br').map((e) => e.encoding)
		).toEqual(['br', 'gzip']);
		expect(acceptedEncodings('gzip;q=0.8').map((e) => e.encoding)).toEqual([
			'gzip'
		]);
		expect(
			acceptedEncodings('br;q=0, gzip').map((e) => e.encoding)
		).toEqual(['gzip']);
		expect(acceptedEncodings(null)).toEqual([]);
	});
});

describe('precompressed assets', () => {
	test('compiled discovery skips runtime packages and keeps public copies', async () => {
		const root = await buildDir();
		await mkdir(join(root, 'node_modules'));
		await writeFile(join(root, 'node_modules', 'private.js'), SCRIPT);
		await writePrecompressedAssets(root);
		expect(
			await Bun.file(join(root, 'node_modules', 'private.js.br')).exists()
		).toBe(true);
		const app = new Elysia().use(
			await createPrecompressedPlugin(root, [], undefined, true)
		);
		const request = (path: string) =>
			app.handle(
				new Request(`http://localhost/${path}`, {
					headers: { 'accept-encoding': 'br' }
				})
			);
		expect((await request('node_modules/private.js')).status).toBe(404);
		expect(
			(await request('react/vendor/react.js')).headers.get(
				'content-encoding'
			)
		).toBe('br');
	});

	test('the build writes brotli and gzip copies only where they pay', async () => {
		const root = await buildDir();
		expect(await writePrecompressedAssets(root)).toBe(2);
		const vendor = join(root, 'react', 'vendor', 'react.js');
		expect(
			brotliDecompressSync(
				await Bun.file(`${vendor}.br`).bytes()
			).toString()
		).toBe(SCRIPT);
		expect(
			gunzipSync(await Bun.file(`${vendor}.gz`).bytes()).toString()
		).toBe(SCRIPT);
		// Too small, and not text: left alone.
		expect(await Bun.file(join(root, 'tiny.css.br')).exists()).toBe(false);
		expect(await Bun.file(join(root, 'photo.png.br')).exists()).toBe(false);
	});

	test('the server sends a copy the browser accepts, and otherwise falls through', async () => {
		const root = await buildDir();
		await writePrecompressedAssets(root);
		const app = new Elysia()
			.use(await createPrecompressedPlugin(root))
			.get('/react/vendor/react.js', () => 'uncompressed');
		const request = (path: string, encoding?: string) =>
			app.handle(
				new Request(`http://localhost${path}`, {
					headers: encoding ? { 'accept-encoding': encoding } : {}
				})
			);

		const brotli = await request('/react/vendor/react.js', 'gzip, br');
		expect(brotli.headers.get('content-encoding')).toBe('br');
		expect(brotli.headers.get('content-type')).toContain('javascript');
		expect(brotli.headers.get('vary')).toBe('Accept-Encoding');
		expect(brotli.headers.get('cache-control')).toBe(
			'public, max-age=0, must-revalidate'
		);
		expect(
			brotliDecompressSync(
				new Uint8Array(await brotli.arrayBuffer())
			).toString()
		).toBe(SCRIPT);

		const hashed = await request(
			'/.absolutejs/generated/Page.a1b2c3d4.js',
			'gzip'
		);
		expect(hashed.headers.get('content-encoding')).toBe('gzip');
		expect(hashed.headers.get('cache-control')).toBe(
			'public, max-age=31536000, immutable'
		);

		const plain = await request('/react/vendor/react.js');
		expect(plain.headers.get('content-encoding')).toBeNull();
		expect(await plain.text()).toBe('uncompressed');
	});

	/* The hashed asset above is recognised from its name — 8 hex characters.
	 * Bun's `[hash]` is base36, so most real build outputs are NOT, and the
	 * build passes its hashed paths instead. This plugin was not given them,
	 * so a compressed `vue-example.wvc7v0t6.css` served
	 * `max-age=0, must-revalidate` while the identical uncompressed file
	 * served `immutable`: the policy depended on the request's
	 * Accept-Encoding, and every real browser takes the compressed half. It
	 * cannot be corrected downstream either, because this plugin answers
	 * from `onRequest` and short-circuits the `onAfterHandle` that applies
	 * the policy to ordinary static responses. */
	test('a base36-hashed build output is immutable compressed too', async () => {
		const root = await buildDir();
		await writeFile(join(root, 'vue-example.wvc7v0t6.css'), SCRIPT);
		await writeFile(join(root, 'icon-512x512.css'), SCRIPT);
		await writePrecompressedAssets(root);
		const app = new Elysia().use(
			await createPrecompressedPlugin(
				root,
				[],
				new Set(['/vue-example.wvc7v0t6.css'])
			)
		);
		const request = (path: string) =>
			app.handle(
				new Request(`http://localhost${path}`, {
					headers: { 'accept-encoding': 'gzip' }
				})
			);

		const hashed = await request('/vue-example.wvc7v0t6.css');
		expect(hashed.headers.get('content-encoding')).toBe('gzip');
		expect(hashed.headers.get('cache-control')).toBe(
			'public, max-age=31536000, immutable'
		);

		/* And the set is still what decides: a name that merely looks hashed
		 * and is not a build output keeps revalidating, compressed or not. */
		const lookalike = await request('/icon-512x512.css');
		expect(lookalike.headers.get('content-encoding')).toBe('gzip');
		expect(lookalike.headers.get('cache-control')).toBe(
			'public, max-age=0, must-revalidate'
		);
	});
});

// Exercise the HTTP boundary: malformed scanner requests must not become 500s,
// and URL-encoded filenames must resolve to the same indexed file on disk.
describe('encoded static paths', () => {
	test('rejects invalid UTF-8 and incomplete escapes without invoking error hooks', async () => {
		const root = await buildDir();
		await writePrecompressedAssets(root);
		const errors: unknown[] = [];
		const app = new Elysia()
			.use(await createPrecompressedPlugin(root))
			.onError(({ error }) => {
				errors.push(error);
			});
		for (const path of ['/..%c0%af..%c0%af.env', '/bad%', '/bad%GG']) {
			for (const method of ['GET', 'HEAD']) {
				const response = await app.handle(
					new Request(`http://localhost${path}`, { method })
				);
				expect(response.status).toBe(400);
			}
		}
		expect(errors).toEqual([]);
	});
	test('serves encoded filenames and does not decode a second time', async () => {
		const root = await buildDir();
		await writeFile(join(root, 'hello world.js'), SCRIPT);
		await writePrecompressedAssets(root);
		const app = new Elysia().use(await createPrecompressedPlugin(root));
		const response = await app.handle(
			new Request('http://localhost/hello%20world.js', {
				headers: { 'accept-encoding': 'br' }
			})
		);
		expect(response.status).toBe(200);
		expect(
			brotliDecompressSync(
				new Uint8Array(await response.arrayBuffer())
			).toString()
		).toBe(SCRIPT);
		const unknown = await app.handle(
			new Request('http://localhost/hello%2520world.js', {
				headers: { 'accept-encoding': 'br' }
			})
		);
		expect(unknown.status).toBe(404);
	});
});

test('compression bounds active file pipelines while preserving every output', async () => {
	const root = await buildDir();
	await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			writeFile(join(root, `chunk-${index}.js`), SCRIPT)
		)
	);
	let peakActive = 0;
	let completed = 0;
	const written = await writePrecompressedAssets(root, {
		concurrency: 2,
		onProgress(progress) {
			peakActive = Math.max(peakActive, progress.activeFiles);
			completed = progress.completedFiles;
		}
	});
	expect(written).toBe(22);
	expect(peakActive).toBe(2);
	expect(completed).toBe(23);
	await Promise.all(
		Array.from({ length: 20 }, async (_, index) => {
			const compressed = await Bun.file(
				join(root, `chunk-${index}.js.br`)
			).bytes();
			expect(brotliDecompressSync(compressed).toString()).toBe(SCRIPT);
		})
	);
});

test('production compression skips server-only artifacts using the static visibility rules', async () => {
	const { productionStaticIgnorePatterns } =
		await import('../../../src/core/serverOnlyStaticFiles');
	const root = await buildDir();
	await writeFile(join(root, 'server-only.js'), SCRIPT);
	await writeFile(join(root, 'client.js'), SCRIPT);
	await writeFile(
		join(root, 'server-outputs.json'),
		JSON.stringify(['server-only.js'])
	);
	await writePrecompressedAssets(root, {
		concurrency: 1,
		ignorePatterns: productionStaticIgnorePatterns(
			root,
			join(root, 'server.js')
		)
	});
	expect(await Bun.file(join(root, 'server-only.js.br')).exists()).toBe(
		false
	);
	expect(await Bun.file(join(root, 'server-only.js.gz')).exists()).toBe(
		false
	);
	expect(await Bun.file(join(root, 'server-only.js')).text()).toBe(SCRIPT);
	expect(await Bun.file(join(root, 'client.js.br')).exists()).toBe(true);
	expect(await Bun.file(join(root, 'client.js.gz')).exists()).toBe(true);
});

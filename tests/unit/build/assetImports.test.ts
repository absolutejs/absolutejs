import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test
} from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
	isAssetImport,
	resolveAssetImport
} from '../../../src/build/assetImports';
import {
	assetUrlModule,
	emitAsset,
	hashedAssetName,
	pruneAssets
} from '../../../src/build/assetUrlPlugin';

describe('isAssetImport', () => {
	const fixtures = resolve(
		import.meta.dir,
		'..',
		'..',
		'..',
		'.test-builds',
		`asset-imports-${process.pid}`
	);
	const pages = join(fixtures, 'pages');

	beforeAll(async () => {
		await mkdir(join(fixtures, 'fonts'), { recursive: true });
		await mkdir(pages, { recursive: true });
		await Promise.all(
			[
				join(pages, 'logo.png'),
				join(pages, 'logo.svg'),
				join(pages, 'data.json'),
				join(fixtures, 'fonts', 'Inter.woff2'),
				join(pages, 'dropdown.component.ts'),
				join(pages, 'user.service.ts')
			].map((path) => writeFile(path, ''))
		);
	});

	afterAll(async () => {
		await rm(fixtures, { force: true, recursive: true });
	});

	test('a relative import of an image, font, JSON or other file', () => {
		expect(isAssetImport('./logo.png', pages)).toBe(true);
		expect(isAssetImport('../fonts/Inter.woff2', pages)).toBe(true);
		expect(isAssetImport('./data.json', pages)).toBe(true);
		expect(isAssetImport('./logo.svg?component', pages)).toBe(true);
	});

	test('an Angular-style module name is an import of its .ts file', () => {
		expect(isAssetImport('./dropdown.component', pages)).toBe(false);
		expect(isAssetImport('./user.service', pages)).toBe(false);
	});

	test('not code, a stylesheet, a package, a missing file or an extensionless path', () => {
		expect(isAssetImport('./helper.ts', pages)).toBe(false);
		expect(isAssetImport('./Child.vue', pages)).toBe(false);
		expect(isAssetImport('./Card.svelte', pages)).toBe(false);
		expect(isAssetImport('./page.module.scss', pages)).toBe(false);
		expect(isAssetImport('./theme.css', pages)).toBe(false);
		expect(isAssetImport('lib/logo.png', pages)).toBe(false);
		expect(isAssetImport('./missing.png', pages)).toBe(false);
		expect(isAssetImport('./state', pages)).toBe(false);
	});
});

/* The source path, absolute (on Windows, under the current drive) and
 * forward-slashed. */
const forwardSlashed = (path: string) => resolve(path).replaceAll('\\', '/');

describe('resolveAssetImport', () => {
	test('the absolute source path, with its query', () => {
		expect(
			resolveAssetImport('../assets/logo.svg?component', '/app/vue/pages')
		).toBe(`${forwardSlashed('/app/vue/assets/logo.svg')}?component`);
		expect(resolveAssetImport('./logo.png', '/app/angular')).toBe(
			forwardSlashed('/app/angular/logo.png')
		);
	});
});

describe('the asset URL module', () => {
	const scratch = resolve(
		import.meta.dir,
		'..',
		'..',
		'..',
		'.test-builds',
		`asset-url-${process.pid}`
	);
	const originalBase = process.env.ABSOLUTE_BASE_PATH;

	afterEach(async () => {
		// Assigning undefined would store the string "undefined", and every
		// later test in the process would render under `/undefined`.
		if (originalBase === undefined)
			Reflect.deleteProperty(process.env, 'ABSOLUTE_BASE_PATH');
		else process.env.ABSOLUTE_BASE_PATH = originalBase;
		Reflect.deleteProperty(globalThis, 'window');
		await rm(scratch, { force: true, recursive: true });
	});

	const load = async (name: string, source: string) => {
		await mkdir(scratch, { recursive: true });
		const path = join(scratch, `${name}-${Date.now()}.mjs`);
		await writeFile(path, source);
		const module: unknown = await import(path);

		return typeof module === 'object' && module !== null
			? Reflect.get(module, 'default')
			: undefined;
	};

	test('names the copy by its content, and copies it once', async () => {
		await mkdir(join(scratch, 'src'), { recursive: true });
		const source = join(scratch, 'src', 'My Logo.PNG');
		await writeFile(source, 'png-bytes');
		const name = emitAsset(source, join(scratch, 'build'));
		expect(name).toBe(hashedAssetName(source, Buffer.from('png-bytes')));
		expect(name).toMatch(/^My-Logo-[a-z0-9]{1,8}\.png$/);
		expect(
			await Bun.file(join(scratch, 'build', '_assets', name)).text()
		).toBe('png-bytes');
		await writeFile(source, 'other-bytes');
		expect(emitAsset(source, join(scratch, 'build'))).not.toBe(name);
	});

	test('an edited file replaces its copy; a copy shared by identical files stays while one still uses it', async () => {
		const build = join(scratch, 'build-edit');
		await mkdir(join(scratch, 'src'), { recursive: true });
		const logo = join(scratch, 'src', 'logo.png');
		const twin = join(scratch, 'src', 'twin.png');
		await writeFile(logo, 'one');
		await writeFile(twin, 'one');
		const first = emitAsset(logo, build);
		emitAsset(twin, build);
		await writeFile(logo, 'two');
		const second = emitAsset(logo, build);
		const twinCopy = hashedAssetName(twin, Buffer.from('one'));
		expect((await readdir(join(build, '_assets'))).sort()).toEqual(
			[second, twinCopy].sort()
		);
		expect(first).not.toBe(twinCopy);
		await writeFile(logo, 'three');
		const third = emitAsset(logo, build);
		expect(await readdir(join(build, '_assets'))).not.toContain(second);
		expect(await readdir(join(build, '_assets'))).toContain(third);
	});

	test('a full build drops the copies of files that are gone, and copies no file claims', async () => {
		const build = join(scratch, 'build-prune');
		await mkdir(join(scratch, 'src'), { recursive: true });
		const kept = join(scratch, 'src', 'kept.png');
		const removed = join(scratch, 'src', 'removed.png');
		await writeFile(kept, 'kept');
		await writeFile(removed, 'removed');
		const keptCopy = emitAsset(kept, build);
		emitAsset(removed, build);
		await writeFile(join(build, '_assets', 'old-abc123.png'), 'old');
		await rm(removed);
		pruneAssets(build);
		expect(await readdir(join(build, '_assets'))).toEqual([keptCopy]);
		expect(
			JSON.parse(await Bun.file(join(build, 'asset-sources.json')).text())
		).toEqual({ [kept]: keptCopy });
	});

	test('is /_assets/<name> on the server, under the process’s base path', async () => {
		process.env.ABSOLUTE_BASE_PATH = 'docs/';
		expect(await load('server', assetUrlModule('logo-abc.png'))).toBe(
			'/docs/_assets/logo-abc.png'
		);
		Reflect.deleteProperty(process.env, 'ABSOLUTE_BASE_PATH');
		expect(await load('server-root', assetUrlModule('logo-abc.png'))).toBe(
			'/_assets/logo-abc.png'
		);
	});

	test('in the browser, under the base path the page’s head left', async () => {
		Reflect.set(globalThis, 'window', { __ABSOLUTE_BASE_PATH__: '/docs' });
		expect(await load('browser', assetUrlModule('logo-abc.png'))).toBe(
			'/docs/_assets/logo-abc.png'
		);
	});
});

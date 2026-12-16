import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
	isAssetImport,
	resolveAssetImport
} from '../../../src/build/assetImports';
import {
	assetUrlModule,
	emitAsset,
	hashedAssetName
} from '../../../src/build/assetUrlPlugin';

describe('isAssetImport', () => {
	test('a relative import of an image, font, JSON or other file', () => {
		expect(isAssetImport('./logo.png')).toBe(true);
		expect(isAssetImport('../fonts/Inter.woff2')).toBe(true);
		expect(isAssetImport('./data.json')).toBe(true);
		expect(isAssetImport('./logo.svg?component')).toBe(true);
	});

	test('not code, a stylesheet, a package or an extensionless path', () => {
		expect(isAssetImport('./helper.ts')).toBe(false);
		expect(isAssetImport('./Child.vue')).toBe(false);
		expect(isAssetImport('./Card.svelte')).toBe(false);
		expect(isAssetImport('./page.module.scss')).toBe(false);
		expect(isAssetImport('./theme.css')).toBe(false);
		expect(isAssetImport('lib/logo.png')).toBe(false);
		expect(isAssetImport('./state')).toBe(false);
	});
});

describe('resolveAssetImport', () => {
	test('the absolute source path, with its query', () => {
		expect(
			resolveAssetImport('../assets/logo.svg?component', '/app/vue/pages')
		).toBe('/app/vue/assets/logo.svg?component');
		expect(resolveAssetImport('./logo.png', '/app/angular')).toBe(
			'/app/angular/logo.png'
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
		process.env.ABSOLUTE_BASE_PATH = originalBase;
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
			await Bun.file(join(scratch, 'build', 'assets', name)).text()
		).toBe('png-bytes');
		await writeFile(source, 'other-bytes');
		expect(emitAsset(source, join(scratch, 'build'))).not.toBe(name);
	});

	test('is /assets/<name> on the server, under the process’s base path', async () => {
		process.env.ABSOLUTE_BASE_PATH = 'docs/';
		expect(await load('server', assetUrlModule('logo-abc.png'))).toBe(
			'/docs/assets/logo-abc.png'
		);
		Reflect.deleteProperty(process.env, 'ABSOLUTE_BASE_PATH');
		expect(await load('server-root', assetUrlModule('logo-abc.png'))).toBe(
			'/assets/logo-abc.png'
		);
	});

	test('in the browser, under the base path the page’s head left', async () => {
		Reflect.set(globalThis, 'window', { __ABSOLUTE_BASE_PATH__: '/docs' });
		expect(await load('browser', assetUrlModule('logo-abc.png'))).toBe(
			'/docs/assets/logo-abc.png'
		);
	});
});

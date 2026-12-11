import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createModuleServer } from '../../../src/dev/moduleServer';

/* Bun's isolated linker (and pnpm) put a package's own dependencies beside
 * it in a store, not in the app's node_modules. The framework's dev client
 * imports @use-gesture/vanilla that way; resolved from the app it was
 * missing, so the browser got an empty stub and the dev toolbar threw
 * "DragGesture is not a constructor" on every page. */
let root = '';
const store = () =>
	join(root, 'node_modules', '.store', 'host', 'node_modules');

const writePackage = async (
	directory: string,
	manifest: Record<string, unknown>,
	files: Record<string, string>
) => {
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
	await Promise.all(
		Object.entries(files).map(([name, contents]) =>
			writeFile(join(directory, name), contents)
		)
	);
};

const served = async (path: string) => {
	const moduleServer = createModuleServer({
		projectRoot: root,
		vendorPaths: {}
	});
	const response = await moduleServer(path);
	expect(response?.status).toBe(200);

	return (await response?.text()) ?? '';
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolutejs-isolated-install-'));
	await writePackage(
		join(store(), 'host'),
		{ module: 'client.js', name: 'host', version: '1.0.0' },
		{
			'client.js': [
				"import { Gesture } from 'gesture-dep';",
				"import { feature } from 'mapped-dep/feature';",
				"import { nothing } from 'not-installed-anywhere';",
				"import { core } from 'core-dep';",
				"import { dragAction } from 'core-dep/actions';",
				'export const made = [new Gesture(), feature, nothing, core, dragAction];'
			].join('\n')
		}
	);
	await writePackage(
		join(store(), 'gesture-dep'),
		{
			main: 'gesture.cjs.js',
			module: 'gesture.esm.js',
			name: 'gesture-dep',
			version: '1.0.0'
		},
		{
			'gesture.cjs.js': 'exports.Gesture = class Gesture {};',
			'gesture.esm.js': 'export class Gesture {}'
		}
	);
	await writePackage(
		join(store(), 'mapped-dep'),
		{
			exports: { './feature': { import: './feature.mjs' } },
			name: 'mapped-dep',
			version: '1.0.0'
		},
		{ 'feature.mjs': 'export const feature = true;' }
	);
	/* Installed once in its own store entry and linked beside host, as the
	 * isolated linker does for a shared dependency. */
	const coreReal = join(
		root,
		'node_modules',
		'.store',
		'core-dep',
		'node_modules',
		'core-dep'
	);
	await writePackage(
		coreReal,
		{ main: 'core.cjs.js', module: 'core.esm.js', name: 'core-dep' },
		{
			'core.cjs.js': 'exports.core = 1;',
			'core.esm.js': 'export const core = 1;'
		}
	);
	await writePackage(
		join(coreReal, 'actions'),
		{ main: 'actions.cjs.js', module: 'actions.esm.js' },
		{
			'actions.cjs.js': 'exports.dragAction = 1;',
			'actions.esm.js': 'export const dragAction = 1;'
		}
	);
	await symlink(coreReal, join(store(), 'core-dep'));
	await symlink(join(store(), 'host'), join(root, 'node_modules', 'host'));
});

afterAll(async () => {
	await rm(root, { force: true, recursive: true });
});

describe("a package's own dependencies under an isolated install", () => {
	test('resolve from the importing file, preferring the ESM entry', async () => {
		const code = await served('/@src/node_modules/host/client.js');

		expect(code).toContain(
			'/@src/node_modules/.store/host/node_modules/gesture-dep/gesture.esm.js'
		);
		expect(code).not.toContain('/@stub/gesture-dep');
	});

	test("honour the dependency's exports map", async () => {
		const code = await served('/@src/node_modules/host/client.js');

		expect(code).toContain(
			'/@src/node_modules/.store/host/node_modules/mapped-dep/feature.mjs'
		);
	});

	test('a subpath directory with its own package.json gets its ESM entry', async () => {
		const code = await served('/@src/node_modules/host/client.js');

		expect(code).toContain('core-dep/actions/actions.esm.js');
		expect(code).not.toContain('actions.cjs.js');
	});

	test('a linked dependency is served by its real path, so it is one module', async () => {
		const code = await served('/@src/node_modules/host/client.js');

		expect(code).toContain(
			'/@src/node_modules/.store/core-dep/node_modules/core-dep/core.esm.js'
		);
		expect(code).not.toContain('host/node_modules/core-dep');
	});

	test('a package installed nowhere is still a stub', async () => {
		const code = await served('/@src/node_modules/host/client.js');

		expect(code).toContain('/@stub/not-installed-anywhere');
	});
});

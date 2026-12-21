import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computeAngularVendorPathsAsync } from '../../../src/build/buildAngularVendor';

const tempRoots = new Set<string>();

const makeTempDir = async () => {
	const dir = await mkdtemp(join(tmpdir(), 'absolute-angular-vendor-'));
	tempRoots.add(dir);

	return dir;
};

afterEach(async () => {
	for (const root of [...tempRoots]) {
		await rm(root, { force: true, recursive: true }).catch(() => {});
		tempRoots.delete(root);
	}
});

describe('buildAngularVendor', () => {
	test('does not vendor Angular build-time packages into the browser vendor', async () => {
		const root = await makeTempDir();
		await mkdir(join(root, 'angular'), { recursive: true });
		await writeFile(
			join(root, 'angular', 'page.ts'),
			`import type { CompilerOptions } from '@angular/compiler-cli';
import { Component } from '@angular/core';

export const options: CompilerOptions | null = null;
export const component = Component;
`
		);

		const paths = await computeAngularVendorPathsAsync(
			[join(root, 'angular')],
			false
		);

		expect(paths['@angular/core']).toBe('/angular/vendor/angular_core.js');
		expect(paths['@angular/compiler-cli']).toBeUndefined();
		expect(paths['@angular/compiler-cli/linker']).toBeUndefined();
	});

	/* Pinned before the two scanning functions were restructured to pass
	 * the lint, and compared against the old version's output on this
	 * fixture and on the example app: identical, order included. The
	 * order matters — it is the order vendor bundles are built in. */
	const fixture = async () => {
		const root = await makeTempDir();
		const write = async (path: string, contents: string) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		};
		await write(
			'angular/pages/home.ts',
			`import { Component } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';
import { local } from './local';
import { renderApplication } from '@angular/platform-server';
import '@src/alias';
export const used = [Component, HttpClient, toSignal, map, local, renderApplication];
`
		);
		await write(
			'angular/build/skipped.ts',
			"import { FormsModule } from '@angular/forms';\nexport const forms = FormsModule;\n"
		);
		await write(
			'other/widget.tsx',
			"import { Title } from '@angular/platform-browser';\nimport { animate } from '@angular/animations';\nexport const used = [Title, animate];\n"
		);
		await write('other/broken.ts', 'this is not ) valid { typescript');

		return [join(root, 'angular'), join(root, 'other'), join(root, 'gone')];
	};

	test('finds Angular imports in source order, directory by directory', async () => {
		const found = Object.keys(
			await computeAngularVendorPathsAsync(await fixture(), false)
		);

		expect(found.slice(0, 5)).toEqual([
			'@angular/core',
			'@angular/common/http',
			'@angular/core/rxjs-interop',
			'@angular/platform-browser',
			'@angular/animations'
		]);
	});

	test('skips build output, server-only packages, and files it cannot parse', async () => {
		const found = Object.keys(
			await computeAngularVendorPathsAsync(await fixture(), false)
		);

		expect(found).not.toContain('@angular/forms');
		expect(found).not.toContain('@angular/platform-server');
		expect(found).not.toContain('rxjs');
	});

	/* Reached only through another package's own imports. */
	test('follows dependencies to the Angular subpaths they import', async () => {
		const found = Object.keys(
			await computeAngularVendorPathsAsync(await fixture(), false)
		);

		expect(found).toContain('@angular/core/primitives/signals');
	});

	test('adds the compiler when components are compiled at run time', async () => {
		const dirs = await fixture();
		const aot = Object.keys(
			await computeAngularVendorPathsAsync(dirs, false)
		);
		const jit = Object.keys(
			await computeAngularVendorPathsAsync(dirs, true)
		);

		expect(aot).not.toContain('@angular/compiler');
		expect(jit).toContain('@angular/compiler');
	});

	test('vendors a package whose entry only re-exports its partially compiled components', async () => {
		const root = await makeTempDir();
		const write = async (path: string, contents: string) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		};
		const barrel = async (name: string, component: string) => {
			await write(
				`node_modules/${name}/package.json`,
				JSON.stringify({ main: 'index.js', name, type: 'module' })
			);
			await write(
				`node_modules/${name}/index.js`,
				"export { Thing } from './lib/thing.js';\n"
			);
			await write(`node_modules/${name}/lib/thing.js`, component);
		};
		await barrel(
			'ng-barrel-lib',
			'import * as i0 from "@angular/core";\nexport class Thing {}\ni0.ɵɵngDeclareComponent({ type: Thing });\n'
		);
		await barrel('plain-barrel-lib', 'export class Thing {}\n');
		await write(
			'islands/island.ts',
			"import { Thing } from 'ng-barrel-lib';\nimport { Thing as Plain } from 'plain-barrel-lib';\nexport const used = [Thing, Plain];\n"
		);
		const previous = process.cwd();
		process.chdir(root);
		try {
			const paths = await computeAngularVendorPathsAsync(
				[join(root, 'islands')],
				false
			);

			expect(paths['ng-barrel-lib']).toBe(
				'/angular/vendor/ng-barrel-lib.js'
			);
			expect(paths['plain-barrel-lib']).toBeUndefined();
		} finally {
			process.chdir(previous);
		}
	});
	test('follows the imports of a package entry picked by its browser condition', async () => {
		// The shape of `@absolutejs/absolute/angular`: its default (server)
		// entry is self-contained, and only its browser entry imports the
		// precompiled components subpath, which must still be vendored.
		const root = await makeTempDir();
		const write = async (path: string, contents: string) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		};
		const pkg = 'node_modules/dual-entry-lib';
		await write(
			`${pkg}/package.json`,
			JSON.stringify({
				exports: {
					'.': { browser: './browser.js', import: './server.js' },
					'./components': { import: './components/index.js' }
				},
				name: 'dual-entry-lib',
				type: 'module'
			})
		);
		await write(`${pkg}/server.js`, 'export class Thing {}\n');
		await write(
			`${pkg}/browser.js`,
			"export { Thing } from 'dual-entry-lib/components';\n"
		);
		await write(
			`${pkg}/components/index.js`,
			"export { Thing } from './thing.js';\n"
		);
		await write(
			`${pkg}/components/thing.js`,
			'import * as i0 from "@angular/core";\nexport class Thing {}\ni0.ɵɵngDeclareComponent({ type: Thing });\n'
		);
		await write(
			'pages/page.ts',
			"import { Thing } from 'dual-entry-lib';\nexport const used = Thing;\n"
		);
		const previous = process.cwd();
		process.chdir(root);
		try {
			const paths = await computeAngularVendorPathsAsync(
				[join(root, 'pages')],
				false
			);

			expect(paths['dual-entry-lib/components']).toBe(
				'/angular/vendor/dual-entry-lib_components.js'
			);
			expect(paths['dual-entry-lib']).toBeUndefined();
		} finally {
			process.chdir(previous);
		}
	});
});

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildForgivingMissingExports } from '../../../src/build/missingExports';

const roots: string[] = [];

afterAll(async () => {
	await Promise.all(
		roots.map((root) => rm(root, { force: true, recursive: true }))
	);
});

const project = async (entry: string) => {
	const root = await mkdtemp(join(tmpdir(), 'missing-exports-'));
	roots.push(root);
	await mkdir(join(root, 'node_modules', 'lib'), { recursive: true });
	await writeFile(
		join(root, 'node_modules', 'lib', 'package.json'),
		'{ "name": "lib", "type": "module", "exports": "./index.mjs" }'
	);
	await writeFile(
		join(root, 'node_modules', 'lib', 'index.mjs'),
		'export const real = 1;\nexport default "the default";\n'
	);
	await mkdir(join(root, 'node_modules', 'nodefault'), { recursive: true });
	await writeFile(
		join(root, 'node_modules', 'nodefault', 'package.json'),
		'{ "name": "nodefault", "type": "module", "exports": "./index.mjs" }'
	);
	await writeFile(
		join(root, 'node_modules', 'nodefault', 'index.mjs'),
		'export const named = 2;\n'
	);
	await writeFile(join(root, 'entry.js'), entry);

	return root;
};

const valuesOf = async (root: string) => {
	const result = await buildForgivingMissingExports({
		entrypoints: [join(root, 'entry.js')],
		outdir: join(root, 'out'),
		target: 'bun',
		throw: false
	});
	if (!result.success) return { logs: result.logs.map((log) => log.message) };
	const module: unknown = await import(join(root, 'out', 'entry.js'));

	return {
		values:
			typeof module === 'object' && module !== null
				? Reflect.get(module, 'values')
				: undefined
	};
};

describe('an import of a name its module does not export', () => {
	test('is undefined, as webpack has it, and everything else still imports', async () => {
		const root = await project(`import def, { real, gone } from 'lib';
import {
	alsoGone
} from 'lib';
import missingDefault, { named } from 'nodefault';
export const values = [def, real, gone, alsoGone, missingDefault, named];
`);
		expect(await valuesOf(root)).toEqual({
			values: ['the default', 1, undefined, undefined, undefined, 2]
		});
	});

	test('a re-export of one is undefined too', async () => {
		const root = await project(`export { gone, real } from 'lib';
import * as self from './entry.js';
export const values = [self.gone, self.real];
`);
		expect(await valuesOf(root)).toEqual({ values: [undefined, 1] });
	});

	test('any other error still fails the build', async () => {
		const root = await project(`import { gone } from 'lib';
import { nothing } from './not-there.js';
export const values = [gone, nothing];
`);
		const outcome = await valuesOf(root);
		expect('logs' in outcome).toBe(true);
	});
});

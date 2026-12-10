import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
	describeDuplicate,
	duplicatedAbsolutePackages,
	findAbsolutePackageCopies
} from '../../../src/cli/absolutePackageCopies';

/* An app had a nested `@absolutejs/mcp` 0.30.1 inside `@absolutejs/agent`
 * next to its own 0.33.1, a typecheck that failed because of it, and a
 * doctor that reported "all good". */

const roots: string[] = [];

const install = async (
	root: string,
	relativePath: string,
	name: string,
	version: string
) => {
	const directory = join(root, relativePath);
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, 'package.json'),
		JSON.stringify({ name, version })
	);
};

const makeRoot = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-copies-'));
	roots.push(root);

	return root;
};

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

describe('findAbsolutePackageCopies', () => {
	test('finds top-level and nested copies, and who carries each', async () => {
		const root = await makeRoot();
		await install(
			root,
			'node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.33.1'
		);
		await install(
			root,
			'node_modules/@absolutejs/agent',
			'@absolutejs/agent',
			'0.37.0'
		);
		await install(
			root,
			'node_modules/@absolutejs/agent/node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.30.1'
		);
		await install(root, 'node_modules/elysia', 'elysia', '1.4.0');

		const copies = findAbsolutePackageCopies(root);
		const mcp = copies.filter((copy) => copy.name === '@absolutejs/mcp');

		expect(copies.map((copy) => copy.name)).not.toContain('elysia');
		expect(mcp.map((copy) => [copy.version, copy.carrier])).toEqual([
			['0.30.1', '@absolutejs/agent'],
			['0.33.1', null]
		]);
	});

	test('finds a copy nested under a package outside the scope', async () => {
		const root = await makeRoot();
		await install(
			root,
			'node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.33.1'
		);
		await install(
			root,
			'node_modules/some-tool/node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.29.0'
		);

		const nested = findAbsolutePackageCopies(root).find(
			(copy) => copy.version === '0.29.0'
		);

		expect(nested?.carrier).toBe('some-tool');
	});

	test('does not loop on a symlinked node_modules', async () => {
		const root = await makeRoot();
		await install(
			root,
			'node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.33.1'
		);
		await mkdir(join(root, 'node_modules/@absolutejs/mcp/node_modules'), {
			recursive: true
		});
		await symlink(
			join(root, 'node_modules'),
			join(root, 'node_modules/@absolutejs/mcp/node_modules/loop')
		);

		expect(findAbsolutePackageCopies(root)).toHaveLength(1);
	});

	test('is empty without node_modules', async () => {
		expect(findAbsolutePackageCopies(await makeRoot())).toEqual([]);
	});
});

describe('duplicatedAbsolutePackages', () => {
	test('reports only packages installed more than once', async () => {
		const root = await makeRoot();
		await install(
			root,
			'node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.33.1'
		);
		await install(
			root,
			'node_modules/@absolutejs/auth',
			'@absolutejs/auth',
			'0.65.0'
		);
		await install(
			root,
			'node_modules/@absolutejs/agent/node_modules/@absolutejs/mcp',
			'@absolutejs/mcp',
			'0.30.1'
		);

		const duplicated = duplicatedAbsolutePackages(
			findAbsolutePackageCopies(root)
		);

		expect(duplicated.map((entry) => entry.name)).toEqual([
			'@absolutejs/mcp'
		]);
	});
});

describe('describeDuplicate', () => {
	test('groups copies by version, top level first', () => {
		const line = describeDuplicate({
			copies: [
				{
					carrier: '@absolutejs/agent-control',
					name: '@absolutejs/manifest',
					path: 'a',
					version: '0.7.3'
				},
				{
					carrier: null,
					name: '@absolutejs/manifest',
					path: 'b',
					version: '0.9.0'
				},
				{
					carrier: '@absolutejs/agent-inbox',
					name: '@absolutejs/manifest',
					path: 'c',
					version: '0.7.3'
				}
			],
			name: '@absolutejs/manifest'
		});

		expect(line).toBe(
			'@absolutejs/manifest: 0.9.0 top level; 0.7.3 in agent-control, agent-inbox'
		);
	});
});

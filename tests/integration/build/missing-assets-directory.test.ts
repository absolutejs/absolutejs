import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { build } from '../../../src/core/build';

/* A configured assets or public folder that isn't on disk builds.
 *
 * Git keeps no empty folders, so an app whose asset folders hold nothing
 * yet arrives in a fresh clone without its assets folder at all. The
 * build copied it unconditionally and cpSync's ENOENT failed the whole
 * production build on the host. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const fixtureRoot = join(
	repoRoot,
	'.test-builds',
	`missing-assets-${process.pid}`
);
const buildDir = join(fixtureRoot, 'build');
const at = (path: string) => relative(process.cwd(), join(fixtureRoot, path));

afterAll(() => rm(fixtureRoot, { force: true, recursive: true }));

describe('configured folders that are not there', () => {
	test('a missing assets and public folder build with nothing copied', async () => {
		await build({
			assetsDirectory: at('src/backend/assets'),
			buildDirectory: at('build'),
			mode: 'production',
			options: { throwOnError: true },
			publicDirectory: at('public')
		});

		expect(existsSync(join(buildDir, 'manifest.json'))).toBe(true);
		expect(existsSync(join(buildDir, 'assets'))).toBe(false);
	});

	test('an assets folder that is there is still copied', async () => {
		await mkdir(join(fixtureRoot, 'assets', 'svg'), { recursive: true });
		await writeFile(
			join(fixtureRoot, 'assets', 'svg', 'logo.svg'),
			'<svg xmlns="http://www.w3.org/2000/svg"/>'
		);
		await build({
			assetsDirectory: at('assets'),
			buildDirectory: at('build'),
			mode: 'production',
			options: { throwOnError: true }
		});

		expect(existsSync(join(buildDir, 'assets', 'svg', 'logo.svg'))).toBe(
			true
		);
	});
});

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd } from '../../../src/cli/scripts/add';

/* `absolute add angular --zone` on a project that already has Angular
 * switches it to zone.js change detection instead of reporting "nothing to
 * do". `--no-install` keeps the test off the registry. */

const directories: string[] = [];
const startDirectory = process.cwd();
const writes: string[] = [];
const originalWrite = process.stdout.write.bind(process.stdout);

afterEach(() => {
	process.chdir(startDirectory);
	process.stdout.write = originalWrite;
	process.exitCode = 0;
	writes.length = 0;
});

afterAll(async () => {
	await Promise.all(
		directories.map((dir) => rm(dir, { force: true, recursive: true }))
	);
});

const captureOutput = () => {
	process.stdout.write = (chunk: string | Uint8Array) => {
		writes.push(String(chunk));

		return true;
	};
};

const project = async (config: string) => {
	const dir = await mkdtemp(join(tmpdir(), 'absolute-add-zone-cli-'));
	directories.push(dir);
	await mkdir(join(dir, 'src', 'frontend', 'angular'), { recursive: true });
	const configPath = join(dir, 'absolute.config.ts');
	await writeFile(configPath, config);
	process.chdir(dir);

	return configPath;
};

describe('absolute add angular --zone', () => {
	test('switches a project that already has Angular to zone mode', async () => {
		const configPath = await project(`export default {
	angularDirectory: './src/frontend/angular',
	buildDirectory: 'build'
};
`);
		captureOutput();
		await runAdd(['angular', '--zone', '--no-install']);

		const text = await readFile(configPath, 'utf8');
		expect(text).toContain("angular: {\n\t\tchangeDetection: 'zone'\n\t}");
		expect(writes.join('')).toContain('zone.js@0.16.2');
		expect(process.exitCode ?? 0).toBe(0);
	});

	test('refuses --zone for a framework other than Angular', async () => {
		const configPath = await project(`export default {
	buildDirectory: 'build'
};
`);
		captureOutput();
		await runAdd(['react', '--zone', '--no-install']);

		expect(process.exitCode).toBe(1);
		expect(writes.join('')).toContain('--zone applies to Angular only');
		expect(await readFile(configPath, 'utf8')).not.toContain('angular');
	});
});

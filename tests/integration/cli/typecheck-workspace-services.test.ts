import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';

/* A workspace service kept in its own folder, with its own config file
 * (`{ cwd: 'apps/web', config: 'absolute.config.ts' }`, as
 * `absolute workspace dev` runs it): `absolute typecheck` reads that config
 * and resolves its directories from the service's folder. Before, it read
 * neither, so the service had no pages and `asset(manifest, 'HomeIndex')`
 * was checked against nothing. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(repoRoot, 'src', 'cli', 'index.ts');
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((directory) => rm(directory, { force: true, recursive: true }))
	);
});

const workspace = async (key: string) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-workspace-check-'));
	directories.push(root);
	const write = async (path: string, contents: string) => {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), contents);
	};
	await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
	await write(
		'package.json',
		JSON.stringify({ name: 'workspace-check', type: 'module' })
	);
	await write(
		'tsconfig.json',
		JSON.stringify({
			compilerOptions: {
				module: 'ESNext',
				moduleResolution: 'bundler',
				skipLibCheck: true,
				strict: true,
				target: 'ESNext',
				types: ['bun']
			},
			include: ['apps']
		})
	);
	await write(
		'absolute.config.ts',
		"export default {\n\tweb: { config: 'absolute.config.ts', cwd: 'apps/web', entry: 'server.ts' }\n};\n"
	);
	await write(
		'apps/web/absolute.config.ts',
		"export default { buildDirectory: './build', htmlDirectory: './html' };\n"
	);
	await write('apps/web/html/pages/Home.html', '<h1>Home</h1>\n');
	await write(
		'apps/web/server.ts',
		`import { asset } from '@absolutejs/absolute';\n\ndeclare const manifest: Record<string, string>;\n\nexport const home = asset(manifest, '${key}');\n`
	);

	return root;
};

const typecheck = async (cwd: string) => {
	const proc = Bun.spawn([process.execPath, CLI_PATH, 'typecheck'], {
		cwd,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);

	return { exitCode, output: `${stdout}\n${stderr}` };
};

describe('absolute typecheck in a workspace of services in their own folders', () => {
	test("a service's page key is known", async () => {
		const result = await typecheck(await workspace('Home'));

		expect(result.output).not.toMatch(/TS\d{4}/);
		expect(result.exitCode).toBe(0);
	}, 120_000);

	test('a key the service does not have is an error', async () => {
		const result = await typecheck(await workspace('Abuot'));

		expect(result.output).toContain('TS2345');
		expect(result.output).toContain('apps/web/server.ts');
		expect(result.exitCode).not.toBe(0);
	}, 120_000);
});

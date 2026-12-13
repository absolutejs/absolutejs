import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, test } from 'bun:test';

const CLI_PATH = resolve(import.meta.dir, '..', '..', '..', 'src/cli/index.ts');
const SHIM = resolve(
	import.meta.dir,
	'..',
	'..',
	'..',
	'types/style-module-shim.d.ts'
);
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((directory) => rm(directory, { force: true, recursive: true }))
	);
});

/* In an installed project the style shim sits in node_modules, which the
 * generated config excludes, and an exclude removes an include match even
 * when the include names the file. So the shim was never read, and every
 * `import './site.css'` failed with TS2882 until the project declared `*.css`
 * itself: every new Studio build hit it on its first check (2026-12-13). */

const AGENT_MARKERS = ['AGENT', 'AI_AGENT', 'CLAUDECODE', 'REPL_ID'];

test('a side-effect stylesheet import passes with the installed style shim', async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-style-shim-'));
	directories.push(root);
	const files: Record<string, string> = {
		'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
		'src/page.ts': "import './page.css';\nexport const page = 1;\n",
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				module: 'ESNext',
				moduleResolution: 'bundler',
				noUncheckedSideEffectImports: true,
				strict: true,
				target: 'ESNext'
			},
			// As the starter's tsconfig has it.
			exclude: ['node_modules', 'build', 'dist'],
			include: ['src/**/*.ts']
		})
	};
	await Promise.all(
		Object.entries(files).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	const installed = join(
		root,
		'node_modules/@absolutejs/absolute/dist/types/style-module-shim.d.ts'
	);
	await mkdir(dirname(installed), { recursive: true });
	await copyFile(SHIM, installed);

	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !AGENT_MARKERS.includes(name)
		)
	);
	const proc = Bun.spawn(['bun', CLI_PATH, 'typecheck'], {
		cwd: root,
		env: { ...inherited, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);
	const output = `${stdout}\n${stderr}`;

	expect(output).not.toContain('TS2882');
	expect(exitCode).toBe(0);
}, 120_000);

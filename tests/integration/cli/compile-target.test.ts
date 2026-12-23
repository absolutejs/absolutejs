import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getAvailablePort } from '../../helpers/ports';

/* `absolute compile --target`: an executable for another platform.
 *
 * The fixture has a static HTML page and an API route, compiled for the
 * other operating system (Linux from macOS, macOS from Linux), with the
 * architecture of this machine. The executable's header has to be the
 * target's format. Where Docker is running and the target is Linux, the
 * executable is also started in a Linux container and asked for the page
 * and the API, which is the claim that matters: it runs there.
 *
 * Bun downloads the target's runtime on first use, so the first run needs
 * the network. The CLI and the fixture's imports are this checkout's
 * sources, not the package name. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const FRAMEWORK = join(repoRoot, 'src', 'index.ts').replace(/\\/g, '/');

const HOST_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const TARGET_OS = process.platform === 'linux' ? 'darwin' : 'linux';
const TARGET = `${TARGET_OS}-${HOST_ARCH}`;
const DOCKER_IMAGE = 'oven/bun:1.4.4-slim';

const CONFIG = `import { defineConfig } from '${FRAMEWORK}';

export default defineConfig({
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html'
});
`;

const SERVER_TS = `import { Elysia } from 'elysia';
import { asset, handleHTMLPageRequest, networking, prepare } from '${FRAMEWORK}';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () => handleHTMLPageRequest(asset(manifest, 'TargetPage')))
	.get('/api/ping', () => ({ platform: process.platform, pong: true }))
	.use(networking);
`;

const PAGE = `<!doctype html>
<html lang="en">
	<head><title>Target page</title></head>
	<body><p id="ok">TARGET_PAGE_OK</p></body>
</html>
`;

const ELF = [0x7f, 0x45, 0x4c, 0x46];
const MACH_O_64 = [0xcf, 0xfa, 0xed, 0xfe];

let root = '';
let compileOutput = '';
let compileExit = -1;

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(target, { recursive: true });
	const entries = await readdir(source);
	await Promise.all(
		entries
			.filter((name) => name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name)))
	);
};

const runCli = async (args: string[]) => {
	const child = Bun.spawn(['bun', CLI_ENTRY, ...args], {
		cwd: root,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited
	]);

	return { exit, output: `${stdout}\n${stderr}` };
};

const dockerAvailable = async () => {
	try {
		const probe = Bun.spawn(['docker', 'image', 'inspect', DOCKER_IMAGE], {
			stderr: 'ignore',
			stdout: 'ignore'
		});

		return (await probe.exited) === 0;
	} catch {
		return false;
	}
};

const waitFor = async (url: string, attempt = 0): Promise<Response> => {
	const response = await fetch(url).catch(() => undefined);
	if (response?.ok) return response;
	await response?.body?.cancel();
	if (attempt >= 120) throw new Error(`nothing answered at ${url}`);
	await Bun.sleep(500);

	return waitFor(url, attempt + 1);
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolute-compile-target-'));
	await mkdir(join(root, 'src', 'frontend', 'html', 'pages'), {
		recursive: true
	});
	await writeFile(join(root, 'absolute.config.ts'), CONFIG);
	await writeFile(join(root, 'server.ts'), SERVER_TS);
	await writeFile(
		join(root, 'src', 'frontend', 'html', 'pages', 'TargetPage.html'),
		PAGE
	);
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ name: 'compile-target-fixture', type: 'module' })
	);
	await linkNodeModules(root);

	const result = await runCli([
		'compile',
		'server.ts',
		'--outdir',
		'out',
		'--outfile',
		'out/app',
		'--target',
		TARGET
	]);
	compileOutput = result.output;
	compileExit = result.exit;
}, 600_000);

afterAll(async () => {
	if (root) await rm(root, { force: true, recursive: true });
});

describe(`absolute compile --target ${TARGET}`, () => {
	test('an unknown target stops the command before it builds anything', async () => {
		const result = await runCli([
			'compile',
			'server.ts',
			'--outdir',
			'bad-out',
			'--target',
			'linux-sparc'
		]);

		expect(result.exit).toBe(1);
		expect(result.output).toContain('Unknown compile target "linux-sparc"');
		expect(result.output).not.toContain('Building assets');
	});

	test('writes an executable in the target platform’s format', async () => {
		expect({ exit: compileExit, output: compileOutput }).toEqual({
			exit: 0,
			output: expect.stringContaining(`Built for ${TARGET}`)
		});
		const header = [
			...new Uint8Array(
				await Bun.file(join(root, 'out', 'app'))
					.slice(0, 4)
					.arrayBuffer()
			)
		];

		expect(header).toEqual(TARGET_OS === 'linux' ? ELF : MACH_O_64);
	});

	test('the Linux executable serves its page and API in a Linux container', async () => {
		if (TARGET_OS !== 'linux' || !(await dockerAvailable())) {
			console.warn(
				`skipped: needs a Linux target and Docker with ${DOCKER_IMAGE}`
			);

			return;
		}
		expect(existsSync(join(root, 'out', 'app'))).toBe(true);
		const port = await getAvailablePort();
		const name = `absolute-compile-target-${port}`;
		const container = Bun.spawn(
			[
				'docker',
				'run',
				'--rm',
				'--name',
				name,
				'-p',
				`${port}:3000`,
				'-e',
				'PORT=3000',
				'-e',
				'NODE_ENV=production',
				'-e',
				'TELEMETRY_OFF=1',
				'-v',
				`${join(root, 'out')}:/app`,
				'-w',
				'/app',
				DOCKER_IMAGE,
				'/app/app'
			],
			{ stderr: 'pipe', stdout: 'pipe' }
		);
		try {
			const page = await waitFor(`http://localhost:${port}/`);
			const ping = await fetch(`http://localhost:${port}/api/ping`);

			expect(await page.text()).toContain('TARGET_PAGE_OK');
			expect(await ping.json()).toEqual({
				platform: 'linux',
				pong: true
			});
		} finally {
			await Bun.spawn(['docker', 'rm', '-f', name], {
				stderr: 'ignore',
				stdout: 'ignore'
			}).exited;
			await container.exited;
		}
	}, 120_000);

	test('names no native addon when the build has none', async () => {
		expect(compileOutput).not.toContain('native addons were built');
		expect(
			JSON.parse(
				await readFile(join(root, 'out', 'manifest.json'), 'utf-8')
			)
		).toHaveProperty('TargetPage');
	});
});

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { MobileConfig } from '../../../types/build';
import { beginAbsoluteMobileBuild } from '../../../src/mobile/buildCapture';
import { finalizeAbsoluteMobileCompatibilityBuild } from '../../../src/mobile/buildPipeline';
import { loadAbsoluteDeviceCapabilityProviders } from '../../../src/mobile/deviceCapabilities';

const roots: string[] = [];
const REPOSITORY = resolve(import.meta.dir, '../../..');
const BUILD_TIMEOUT_MS = 60_000;
const SECRET = 'ABSOLUTE_TEST_UNSET_DATABASE_URL';

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

const mobile = {
	appId: 'com.example.secrets',
	appName: 'Secrets',
	platforms: ['ios'],
	server: { productionOrigin: 'https://app.example.com' }
} satisfies MobileConfig;

const DATABASE = `if (!process.env.${SECRET}) throw new Error('${SECRET} is not set');
export const db = { query: () => [] };
`;

const serverSource = (mount: string) => `import { Elysia } from 'elysia';
import { handleHTMLPageRequest } from './page';
import { db } from './db';
const asset = (assets: Record<string, string>, key: string) => assets[key] ?? '';
const manifest: Record<string, string> = {};
const pages = new Elysia().get('/', () => handleHTMLPageRequest(asset(manifest, 'Home')));
export const server = new Elysia().get('/api', () => db.query()).use(${mount});
`;

/** A project that satisfies every other requirement of a mobile build. */
const project = async (mount: string) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-mobile-secrets-'));
	roots.push(root);
	const write = async (path: string, source: string) => {
		const file = join(root, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, source);
	};
	const providers = loadAbsoluteDeviceCapabilityProviders(REPOSITORY);
	const specs = ['keyboard', 'systemBars'].flatMap(
		(name) => providers[name]?.packages ?? []
	);
	const installed = specs.map((spec) => ({
		name: spec.slice(0, spec.lastIndexOf('@')),
		version: spec.slice(spec.lastIndexOf('@') + 1)
	}));
	await symlink(
		join(REPOSITORY, 'node_modules'),
		join(root, 'node_modules'),
		'junction'
	);
	await write(
		'package.json',
		JSON.stringify({
			dependencies: Object.fromEntries(
				installed.map(({ name, version }) => [name, version])
			)
		})
	);
	await write('db.ts', DATABASE);
	await write(
		'page.ts',
		'export const handleHTMLPageRequest = (path: string) => path;\n'
	);
	await write('server.ts', serverSource(mount));
	await write('build/home.html', '<!doctype html><main>Home</main>');
	await write('build/manifest.json', JSON.stringify({ Home: '/home.html' }));

	return root;
};

const buildMobile = async (projectRoot: string) => {
	const buildDirectory = join(projectRoot, 'build');
	const capture = beginAbsoluteMobileBuild({
		entry: 'server.ts',
		mobile,
		projectRoot
	});
	const bundle = await Bun.build({
		entrypoints: [join(projectRoot, 'server.ts')],
		external: ['elysia'],
		outdir: buildDirectory,
		plugins: [capture.createPlugin()],
		target: 'bun'
	});
	expect(bundle.success).toBe(true);

	return finalizeAbsoluteMobileCompatibilityBuild({
		buildDirectory,
		capture,
		mobile,
		producerPath: join(buildDirectory, 'server.js'),
		projectRoot
	});
};

describe('mobile production build', () => {
	test(
		'succeeds when the server throws at import without its secrets',
		async () => {
			expect(process.env[SECRET]).toBeUndefined();
			const root = await project('pages');
			const artifact = await buildMobile(root);

			expect(artifact.producer.exportName).toBe('server');
			expect(artifact.routes).toEqual([
				{ method: 'GET', pageId: 'html:Home', pattern: '/' }
			]);
			// The server really cannot start here.
			await expect(import(join(root, 'build/server.js'))).rejects.toThrow(
				`${SECRET} is not set`
			);
		},
		BUILD_TIMEOUT_MS
	);

	test(
		'names the cause and the fix when it has to start the server',
		async () => {
			const root = await project(
				"process.env.BETA === '1' ? new Elysia() : pages"
			);
			const message = await buildMobile(root).then(
				() => '',
				(error: unknown) => String(error)
			);

			expect(message).toContain(
				'server.ts:7: page routes registered conditionally'
			);
			expect(message).toContain(`${SECRET} is not set`);
			expect(message).toContain('register those page routes');
		},
		BUILD_TIMEOUT_MS
	);
});

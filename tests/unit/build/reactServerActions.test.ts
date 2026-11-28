import { afterEach, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	isServerActionSource,
	scanServerActionModules,
	serverActionId,
	serverActionRegistrationPlugin,
	serverActionStubPlugin
} from '../../../src/build/reactServerActions';
import { crossOriginReason } from '../../../src/react/serverComponents/actionEndpoint';

/* Server actions at build time, and the endpoint's origin check. */

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { force: true, recursive: true });
});

const project = (files: Record<string, string>) => {
	// The real path, as the bundler reports it (macOS's tmpdir is a symlink).
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), 'absolute-server-actions-'))
	);
	roots.push(root);
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), contents);
	}

	return root;
};

const ACTIONS = `'use server';
let count = 0;
export async function increment(by: number) { count += by; return count; }
const helper = () => count;
export { helper as read };
export default async function reset() { count = 0; return count; }
`;

describe('a server action module', () => {
	test('opens with the directive, after comments, in either quote', () => {
		expect(isServerActionSource(`'use server';\nexport const a = 1;`)).toBe(
			true
		);
		expect(
			isServerActionSource(`// actions\n/* note */\n"use server";\n`)
		).toBe(true);
		expect(isServerActionSource(`export const a = 'use server';`)).toBe(
			false
		);
		expect(isServerActionSource(`'use client';`)).toBe(false);
	});
});

describe('an action’s id', () => {
	test('is the same on every server built from the same code', () => {
		const first = serverActionId(
			'/a',
			'/a/rsc/actions.ts',
			'increment',
			''
		);
		const second = serverActionId(
			'/b',
			'/b/rsc/actions.ts',
			'increment',
			''
		);

		expect(first).toBe(second);
		expect(first).toMatch(/^[0-9a-f]{32}$/);
	});

	test('differs by export and by file', () => {
		const id = serverActionId('/a', '/a/rsc/actions.ts', 'increment', '');

		expect(serverActionId('/a', '/a/rsc/actions.ts', 'reset', '')).not.toBe(
			id
		);
		expect(
			serverActionId('/a', '/a/rsc/other.ts', 'increment', '')
		).not.toBe(id);
	});

	test('is keyed by the secret when one is set', () => {
		const plain = serverActionId('/a', '/a/x.ts', 'f', '');

		expect(serverActionId('/a', '/a/x.ts', 'f', 'one')).not.toBe(plain);
		expect(serverActionId('/a', '/a/x.ts', 'f', 'one')).toBe(
			serverActionId('/a', '/a/x.ts', 'f', 'one')
		);
	});
});

describe('scanning the server-components directory', () => {
	test('keys each module by its real path, through a symlink', () => {
		const root = project({ 'rsc/actions/counter.ts': ACTIONS });
		const link = `${root}-link`;
		symlinkSync(root, link);
		roots.push(link);
		const modules = scanServerActionModules(join(link, 'rsc'), link);

		expect([...modules.keys()]).toEqual([
			join(root, 'rsc/actions/counter.ts')
		]);
		expect(
			modules.get(join(root, 'rsc/actions/counter.ts'))?.ids.increment
		).toBe(
			serverActionId(
				root,
				join(root, 'rsc/actions/counter.ts'),
				'increment'
			)
		);
	});

	test('finds each action module and gives each export an id', () => {
		const root = project({
			'rsc/actions/counter.ts': ACTIONS,
			'rsc/components/Plain.tsx': `export const Plain = () => null;\n`,
			'rsc/node_modules/pkg/index.ts': `'use server';\nexport const x = 1;\n`
		});
		const modules = scanServerActionModules(join(root, 'rsc'), root);
		const module = modules.get(join(root, 'rsc/actions/counter.ts'));

		expect([...modules.keys()]).toEqual([
			join(root, 'rsc/actions/counter.ts')
		]);
		expect(Object.keys(module?.ids ?? {}).sort()).toEqual([
			'default',
			'increment',
			'read'
		]);
	});
});

describe('the builds', () => {
	const setup = () => {
		const root = project({
			'elsewhere/stray.ts': `'use server';\nexport async function stray() { return 1; }\n`,
			'rsc/actions/counter.ts': ACTIONS,
			'rsc/entry.ts': `export * as actions from './actions/counter';\nexport { default as reset } from './actions/counter';\n`,
			'rsc/stray-entry.ts': `export * from '../elsewhere/stray';\n`
		});
		const directory = join(root, 'rsc');

		return {
			directory,
			modules: scanServerActionModules(directory, root),
			root
		};
	};

	test('the react-server build registers each exported function under its id', async () => {
		const { directory, modules, root } = setup();
		const result = await Bun.build({
			conditions: ['react-server'],
			entrypoints: [join(directory, 'entry.ts')],
			outdir: join(root, 'out-server'),
			plugins: [
				serverActionRegistrationPlugin({
					directory,
					flightServer: Bun.resolveSync(
						'react-server-dom-webpack/server.edge',
						process.cwd()
					),
					modules
				})
			],
			target: 'bun'
		});
		expect(result.success).toBe(true);
		const built: { actions: Record<string, { $$id?: string }> } =
			await import(join(root, 'out-server', 'entry.js'));
		const ids =
			modules.get(join(directory, 'actions/counter.ts'))?.ids ?? {};

		expect(built.actions.increment?.$$id).toBe(ids.increment);
		expect(built.actions.read?.$$id).toBe(ids.read);
		expect(built.actions.default?.$$id).toBe(ids.default);
	});

	test('elsewhere, each export is a stub that cannot run on the server', async () => {
		const { directory, modules, root } = setup();
		const result = await Bun.build({
			entrypoints: [join(directory, 'entry.ts')],
			outdir: join(root, 'out-ssr'),
			plugins: [
				serverActionStubPlugin({
					callServer: { kind: 'server' },
					directory,
					flightClient: Bun.resolveSync(
						'react-server-dom-webpack/client.edge',
						process.cwd()
					),
					modules
				})
			],
			target: 'bun'
		});
		expect(result.success).toBe(true);
		const built: {
			actions: { increment: (by: number) => Promise<number> };
		} = await import(join(root, 'out-ssr', 'entry.js'));

		expect(() => built.actions.increment(1)).toThrow(
			'cannot be called during initial render'
		);
	});

	test('an action module outside the directory stops the build, and says why', async () => {
		const { directory, modules, root } = setup();
		const result = await Bun.build({
			entrypoints: [join(directory, 'stray-entry.ts')],
			outdir: join(root, 'out-stray'),
			plugins: [
				serverActionStubPlugin({
					callServer: { kind: 'server' },
					directory,
					flightClient: Bun.resolveSync(
						'react-server-dom-webpack/client.edge',
						process.cwd()
					),
					modules
				})
			],
			target: 'bun',
			throw: false
		});

		expect(result.success).toBe(false);
		expect(result.logs.map(String).join('\n')).toContain(
			'Move it into that directory'
		);
	});
});

describe('the endpoint’s origin check', () => {
	const request = (headers: Record<string, string>) =>
		new Request('http://acme.test/__absolute/action', {
			headers,
			method: 'POST'
		});

	test('passes this site’s Origin, or Sec-Fetch-Site: same-origin', () => {
		expect(crossOriginReason(request({ origin: 'http://acme.test' }))).toBe(
			undefined
		);
		expect(
			crossOriginReason(request({ 'sec-fetch-site': 'same-origin' }))
		).toBe(undefined);
	});

	test('names what is wrong otherwise', () => {
		expect(
			crossOriginReason(request({ origin: 'http://evil.test' }))
		).toContain('is not this site');
		expect(
			crossOriginReason(request({ 'sec-fetch-site': 'same-site' }))
		).toContain('same-site');
		expect(crossOriginReason(request({}))).toContain(
			'neither an Origin nor a Sec-Fetch-Site'
		);
	});

	/* An Origin that is wrong is not rescued by a Sec-Fetch-Site. */
	test('believes Origin over Sec-Fetch-Site when both are sent', () => {
		expect(
			crossOriginReason(
				request({
					origin: 'http://evil.test',
					'sec-fetch-site': 'same-origin'
				})
			)
		).toContain('is not this site');
	});
});

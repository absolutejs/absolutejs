import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findServerApp, findServerEntry } from '../../../src/build/serverApp';
import { routeMapDeclarationSource } from '../../../src/build/routeMap';

/* The app the route map is typed from: found in the server entry the
 * project runs, so an app writes nothing to get every route typed. */

const roots: string[] = [];

const project = async (files: Record<string, string>) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-server-app-'));
	roots.push(root);
	await Promise.all(
		Object.entries(files).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);

	return root;
};

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

describe('findServerEntry', () => {
	test("the entry the project's scripts run beats the default", async () => {
		const root = await project({
			'app/main.ts': '',
			'package.json': JSON.stringify({
				scripts: {
					dev: 'absolute dev app/main.ts --config absolute.config.ts'
				}
			}),
			'src/backend/server.ts': ''
		});
		expect(findServerEntry(root)).toBe('app/main.ts');
	});

	test('the CLI default when no script names one', async () => {
		const root = await project({ 'src/backend/server.ts': '' });
		expect(findServerEntry(root)).toBe('src/backend/server.ts');
	});
});

describe('findServerApp', () => {
	const entry = (source: string) =>
		project({ 'src/backend/server.ts': source });

	test('an exported const holding a new Elysia() chain', async () => {
		const root = await entry(
			"import { Elysia } from 'elysia';\nexport const server = new Elysia().get('/', () => 'x').listen(3000);\n"
		);
		expect(findServerApp(root)).toMatchObject({
			exportName: 'server',
			kind: 'found'
		});
	});

	test('a default export, and a const exported later under another name', async () => {
		const asDefault = await entry(
			"import { Elysia } from 'elysia';\nexport default new Elysia().get('/', () => 'x');\n"
		);
		expect(findServerApp(asDefault)).toMatchObject({
			exportName: 'default'
		});
		const renamed = await entry(
			"import { Elysia } from 'elysia';\nconst app = new Elysia();\nexport { app as server };\n"
		);
		expect(findServerApp(renamed)).toMatchObject({ exportName: 'server' });
	});

	test('an app annotated with a type is reported, since it carries no routes', async () => {
		const root = await entry(
			"import { Elysia, type AnyElysia } from 'elysia';\nexport const server: AnyElysia = new Elysia();\n"
		);
		expect(findServerApp(root)).toMatchObject({
			kind: 'annotated',
			name: 'server'
		});
	});

	test("Eden's exported `typeof app` alias, preferred to the value", async () => {
		const root = await entry(
			"import { Elysia } from 'elysia';\nexport const app = new Elysia().listen(3000);\nexport type App = typeof app;\n"
		);
		expect(findServerApp(root)).toMatchObject({
			kind: 'type',
			typeName: 'App'
		});
	});

	test('an app that is not exported cannot be imported, so there is none', async () => {
		const root = await entry(
			"import { Elysia } from 'elysia';\nconst server = new Elysia().listen(3000);\n"
		);
		expect(findServerApp(root)).toEqual({ kind: 'none' });
	});
});

describe('routeMapDeclarationSource with an app', () => {
	test('registers the app beside the file routes', () => {
		const source = routeMapDeclarationSource(['/pricing'], {
			exportName: 'server',
			key: 'app:one',
			specifier: '../../src/backend/server'
		});
		expect(source).toContain(
			'import type { server as RegisteredApp } from "../../src/backend/server";'
		);
		expect(source).toContain('"app:one": typeof RegisteredApp;');
		expect(source).toContain('"/pricing": true;');
	});

	test('a type alias is registered as the type itself', () => {
		const source = routeMapDeclarationSource([], {
			exportName: 'App',
			isType: true,
			key: 'app:two',
			specifier: '../../server'
		});
		expect(source).toContain(
			'import type { App as RegisteredApp } from "../../server";'
		);
		expect(source).toContain('"app:two": RegisteredApp;');
	});

	test('an app with no file routes still gets a declaration', () => {
		const source = routeMapDeclarationSource([], {
			exportName: 'default',
			key: 'app:three',
			specifier: '../../server'
		});
		expect(source).toContain(
			'import type RegisteredApp from "../../server";'
		);
		expect(source).not.toContain('AbsoluteRouteMap');
	});
});

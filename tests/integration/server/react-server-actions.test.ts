import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { serverActionId } from '../../../src/build/reactServerActions';
import { openPage } from '../../helpers/browser';

/* React server actions (Phase 2 of docs/REACT_SERVER_COMPONENTS_PLAN.md),
 * under `absolute start`.
 *
 * An action module, a client component that imports and calls it, and a
 * server component that reads the same module's state and passes one of
 * its actions down as a prop. Then the endpoint asked directly, the way a
 * page of another site or a script would.
 *
 * The CLI and the framework are this checkout's sources: the fixture's
 * tsconfig points the package's names at `src/`. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const fromSource = (path: string) =>
	join(repoRoot, 'src', path).replace(/\\/g, '/');
const PORT = 4663;
const ACTION_PATH = '/__absolute/action';

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '${fromSource('index.ts')}';

export default defineConfig({
	buildDirectory: './build',
	reactServerComponentsDirectory: './rsc'
});
`,
	'package.json': JSON.stringify({
		name: 'react-server-actions-fixture',
		type: 'module'
	}),
	// Module state: what an action changes and the page reads.
	'rsc/actions/counter.ts': `'use server';

let count = 0;

export async function increment(by: number) {
	count += by;

	return count;
}

export const current = async () => count;

export async function explode() {
	throw new Error('exploded on purpose');
}

export default async function reset() {
	count = 0;

	return count;
}

export async function addFromForm(formData: FormData) {
	count += Number(formData.get('by'));
}

export async function addBound(by: number, formData: FormData) {
	count += by + (formData.has('extra') ? 1 : 0);
}

export async function subscribe(previous: { message: string; tries: number }, formData: FormData) {
	const email = String(formData.get('email') ?? '');
	const tries = previous.tries + 1;

	return email.includes('@')
		? { message: 'subscribed ' + email, tries }
		: { message: 'not an email: ' + email, tries };
}
`,
	'rsc/components/ActionButtons.tsx': `'use client';

import { useState } from 'react';
import reset, { explode, increment } from '../actions/counter';

type Props = { read: () => Promise<number> };

export const ActionButtons = ({ read }: Props) => {
	const [shown, setShown] = useState('none');
	const say = (promise: Promise<unknown>) =>
		promise.then(
			(value) => setShown('value ' + String(value)),
			(error: unknown) => setShown('error ' + (error instanceof Error ? error.message : String(error)))
		);

	return (
		<div>
			<p data-testid="shown">{shown}</p>
			<button data-testid="increment" onClick={() => say(increment(2))} type="button">add</button>
			<button data-testid="read" onClick={() => say(read())} type="button">read</button>
			<button data-testid="explode" onClick={() => say(explode())} type="button">explode</button>
			<button data-testid="reset" onClick={() => say(reset())} type="button">reset</button>
			<button data-testid="pass-action" onClick={() => say(increment(read as unknown as number))} type="button">pass</button>
		</div>
	);
};
`,
	'rsc/components/Subscribe.tsx': `'use client';

import { useActionState } from 'react';
import { subscribe } from '../actions/counter';

export const Subscribe = () => {
	const [state, formAction] = useActionState(subscribe, { message: 'none', tries: 0 });

	return (
		<form action={formAction} data-testid="subscribe-form">
			<input data-testid="email" name="email" />
			<button data-testid="subscribe" type="submit">go</button>
			<p data-testid="subscribe-message">{state.message}</p>
			<p data-testid="subscribe-tries">{state.tries}</p>
		</form>
	);
};
`,
	'rsc/pages/Forms.tsx': `import { addBound, addFromForm, current } from '../actions/counter';
import { Subscribe } from '../components/Subscribe';

export const Forms = async () => {
	const count = await current();

	return (
		<html lang="en">
			<head>
				<meta charSet="utf-8" />
				<title>Forms</title>
			</head>
			<body>
				<p data-testid="form-count">{count}</p>
				<form action={addFromForm}>
					<input defaultValue="3" name="by" />
					<button data-testid="add-form" type="submit">add</button>
				</form>
				<form action={addBound.bind(null, 10)}>
					<button data-testid="add-bound" type="submit">add 10</button>
				</form>
				<Subscribe />
			</body>
		</html>
	);
};
`,
	'rsc/pages/Home.tsx': `import { current } from '../actions/counter';
import { ActionButtons } from '../components/ActionButtons';

export const Home = async () => {
	const count = await current();

	return (
		<html lang="en">
			<head>
				<meta charSet="utf-8" />
				<title>Actions</title>
			</head>
			<body>
				<p data-testid="server-count">{count}</p>
				<ActionButtons read={current} />
			</body>
		</html>
	);
};
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '${fromSource('index.ts')}';
import { handleReactServerPageRequest } from '${fromSource('react/index.ts')}';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () => handleReactServerPageRequest({ page: asset(manifest, 'HomeRSC') }))
	.get('/forms', () => handleReactServerPageRequest({ page: asset(manifest, 'FormsRSC') }))
	.post('/upload', ({ body }) => 'got ' + String((body as Record<string, unknown>).x))
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			jsx: 'react-jsx',
			paths: {
				'@absolutejs/absolute': [fromSource('index.ts')],
				'@absolutejs/absolute/react': [fromSource('react/index.ts')]
			}
		}
	})
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;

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

const url = (path: string) => `http://localhost:${PORT}${path}`;

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error('production server did not start');
	const up = await fetch(url('/ready'))
		.then(async (response) => {
			await response.body?.cancel();

			return response.ok;
		})
		.catch(() => false);
	if (up) return;
	await Bun.sleep(250);
	await waitForServer(attempt + 1);
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolute-server-actions-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);

	server = Bun.spawn(['bun', CLI_ENTRY, 'start', 'server.ts'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			PORT: String(PORT),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'inherit'
	});
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const idOf = (name: string) =>
	serverActionId(root, join(root, 'rsc/actions/counter.ts'), name);

const post = (
	headers: Record<string, string>,
	body = '[1]',
	path = ACTION_PATH
) =>
	fetch(url(path), {
		body,
		headers: { 'content-type': 'text/plain;charset=UTF-8', ...headers },
		method: 'POST'
	});

describe('a server action, from the page', () => {
	test('runs on the server, and the page reads the state it changed', async () => {
		const session = await openPage(url('/'));
		try {
			const { page } = session;
			expect(await page.getByTestId('server-count').textContent()).toBe(
				'0'
			);

			await page.getByTestId('increment').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="shown"]')
						?.textContent === 'value 2'
			);
			await page.getByTestId('increment').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="shown"]')
						?.textContent === 'value 4'
			);

			// The server component reads the module the action changed.
			await page.reload();
			expect(await page.getByTestId('server-count').textContent()).toBe(
				'4'
			);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('passed down as a prop, it is called through the server too', async () => {
		const session = await openPage(url('/'));
		try {
			const { page } = session;
			await page.getByTestId('read').click();
			await page.waitForFunction(() =>
				document
					.querySelector('[data-testid="shown"]')
					?.textContent?.startsWith('value ')
			);
			expect(await page.getByTestId('shown').textContent()).toBe(
				`value ${await page.getByTestId('server-count').textContent()}`
			);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('one that throws rejects the caller’s promise', async () => {
		const session = await openPage(url('/'));
		try {
			const { page } = session;
			await page.getByTestId('explode').click();
			await page.waitForFunction(() =>
				document
					.querySelector('[data-testid="shown"]')
					?.textContent?.startsWith('error ')
			);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('a default export is an action too', async () => {
		const session = await openPage(url('/'));
		try {
			const { page } = session;
			await page.getByTestId('reset').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="shown"]')
						?.textContent === 'value 0'
			);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('passing one action to another is refused, and says so', async () => {
		const session = await openPage(url('/'));
		try {
			const { page } = session;
			await page.getByTestId('pass-action').click();
			await page.waitForFunction(() =>
				document
					.querySelector('[data-testid="shown"]')
					?.textContent?.startsWith('error ')
			);
			expect(await page.getByTestId('shown').textContent()).toContain(
				'not supported yet'
			);
		} finally {
			await session.close();
		}
	}, 60_000);
});

describe('the endpoint, asked directly', () => {
	test('runs an action for a same-origin request', async () => {
		const response = await post({
			origin: url(''),
			'x-absolute-action': idOf('current')
		});

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/x-component');
		expect(response.headers.get('cache-control')).toBe('no-store');
		await response.body?.cancel();
	});

	test('accepts Sec-Fetch-Site: same-origin without an Origin', async () => {
		const response = await post({
			'sec-fetch-site': 'same-origin',
			'x-absolute-action': idOf('current')
		});

		expect(response.status).toBe(200);
		await response.body?.cancel();
	});

	test('refuses another site, and a request that cannot be told apart from one', async () => {
		const other = await post({
			origin: 'https://evil.test',
			'x-absolute-action': idOf('increment')
		});
		const crossSite = await post({
			'sec-fetch-site': 'cross-site',
			'x-absolute-action': idOf('increment')
		});
		const neither = await post({ 'x-absolute-action': idOf('increment') });

		expect(other.status).toBe(403);
		expect(crossSite.status).toBe(403);
		expect(neither.status).toBe(403);
		expect(await neither.text()).toContain(
			'neither an Origin nor a Sec-Fetch-Site'
		);
	});

	test('answers an unknown id with a 404 the page reads as gone', async () => {
		const response = await post({
			origin: url(''),
			'x-absolute-action': 'f'.repeat(32)
		});

		expect(response.status).toBe(404);
		expect(response.headers.get('x-absolute-action-missing')).toBe('1');
	});

	test('refuses a body React would not send, and a missing id', async () => {
		const json = await fetch(url(ACTION_PATH), {
			body: '[1]',
			headers: {
				'content-type': 'application/json',
				origin: url(''),
				'x-absolute-action': idOf('current')
			},
			method: 'POST'
		});
		const noId = await post({ origin: url('') });

		expect(json.status).toBe(415);
		expect(noId.status).toBe(400);
	});

	test('a module’s helper that is not exported cannot be reached', async () => {
		const response = await post({
			origin: url(''),
			'x-absolute-action': idOf('count')
		});

		expect(response.status).toBe(404);
	});
});

const textOf = async (page: Page, testId: string) =>
	(await page.getByTestId(testId).textContent()) ?? '';

const waitForHydration = (page: Page) =>
	page.waitForFunction(() => {
		const button = document.querySelector('[data-testid="subscribe"]');

		return (
			button !== null &&
			Object.keys(button).some((key) => key.startsWith('__reactFiber'))
		);
	});

/* Submits a form the browser posts itself, and waits for the page the
 * server answers with. */
const submitAndLoad = async (page: Page, testId: string) => {
	await Promise.all([
		page.waitForResponse(
			(response) => response.request().method() === 'POST'
		),
		page.waitForEvent('load'),
		page.getByTestId(testId).click()
	]);
};

describe('a form whose action is a server action, without JavaScript', () => {
	test('runs the action and shows the page as it is after it', async () => {
		const session = await openPage(url('/forms'), {
			javaScriptEnabled: false
		});
		try {
			const { page } = session;
			const before = Number(await textOf(page, 'form-count'));

			await submitAndLoad(page, 'add-form');
			expect(Number(await textOf(page, 'form-count'))).toBe(before + 3);
			expect(new URL(page.url()).pathname).toBe('/forms');

			await submitAndLoad(page, 'add-bound');
			expect(Number(await textOf(page, 'form-count'))).toBe(before + 13);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('useActionState shows what the action returned', async () => {
		const session = await openPage(url('/forms'), {
			javaScriptEnabled: false
		});
		try {
			const { page } = session;
			await page.getByTestId('email').fill('nope');
			await submitAndLoad(page, 'subscribe');
			expect(await textOf(page, 'subscribe-message')).toBe(
				'not an email: nope'
			);
			expect(await textOf(page, 'subscribe-tries')).toBe('1');

			// The next submission starts from the state the last one left.
			await page.getByTestId('email').fill('a@b.test');
			await submitAndLoad(page, 'subscribe');
			expect(await textOf(page, 'subscribe-message')).toBe(
				'subscribed a@b.test'
			);
			expect(await textOf(page, 'subscribe-tries')).toBe('2');
		} finally {
			await session.close();
		}
	}, 60_000);
});

describe('a form whose action is a server action, with JavaScript', () => {
	test('useActionState updates without leaving the page', async () => {
		const session = await openPage(url('/forms'));
		try {
			const { page } = session;
			await waitForHydration(page);
			await page.getByTestId('email').fill('c@d.test');
			let navigated = false;
			page.on('framenavigated', () => {
				navigated = true;
			});
			await page.getByTestId('subscribe').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="subscribe-message"]')
						?.textContent === 'subscribed c@d.test'
			);
			expect(navigated).toBe(false);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('a page answered with an action’s result hydrates with it', async () => {
		const errors: string[] = [];
		const session = await openPage(url('/forms'), {
			consoleLog: (message) => errors.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) => errors.push(error.message));
			await page.getByTestId('email').fill('e@f.test');
			// Posted by the browser itself, as it is before hydration.
			await Promise.all([
				page.waitForEvent('load'),
				page.evaluate(() => {
					const form = document.querySelector(
						'[data-testid="subscribe-form"]'
					);
					if (form instanceof HTMLFormElement) form.submit();
				})
			]);
			expect(await textOf(page, 'subscribe-message')).toBe(
				'subscribed e@f.test'
			);

			// Hydrated with that state: the next submission, through
			// JavaScript, continues from it.
			await waitForHydration(page);
			await page.getByTestId('email').fill('nope');
			await page.getByTestId('subscribe').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="subscribe-tries"]')
						?.textContent === '2'
			);
			expect(await textOf(page, 'subscribe-message')).toBe(
				'not an email: nope'
			);
			expect(
				errors.filter((message) => /hydrat|#418|#423/i.test(message))
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});

describe('a form post, asked directly', () => {
	const formPost = (
		fields: Record<string, string>,
		headers: Record<string, string>,
		path = '/forms'
	) => {
		const body = new FormData();
		for (const [name, value] of Object.entries(fields))
			body.append(name, value);

		return fetch(url(path), {
			body,
			headers,
			method: 'POST',
			redirect: 'manual'
		});
	};

	test('is answered with the page, never stored', async () => {
		const response = await formPost(
			{ [`$ACTION_ID_${idOf('addFromForm')}`]: '', by: '0' },
			{ origin: url('') }
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).toContain('data-testid="form-count"');
	});

	test('from another site, is refused', async () => {
		const response = await formPost(
			{ [`$ACTION_ID_${idOf('addFromForm')}`]: '', by: '100' },
			{ origin: 'https://evil.test' }
		);

		expect(response.status).toBe(403);
	});

	test('naming an action the server does not have, is a 404', async () => {
		const response = await formPost(
			{ [`$ACTION_ID_${'f'.repeat(32)}`]: '' },
			{ origin: url('') }
		);

		expect(response.status).toBe(404);
		expect(response.headers.get('x-absolute-action-missing')).toBe('1');
	});

	test('whose action throws, gets an error page', async () => {
		const response = await formPost(
			{ [`$ACTION_ID_${idOf('explode')}`]: '' },
			{ origin: url('') }
		);

		expect(response.status).toBe(500);
		expect(response.headers.get('content-type')).toContain('text/html');
	});

	test('without an action field, reaches its own route untouched', async () => {
		const response = await formPost(
			{ x: '1' },
			{ origin: url('') },
			'/upload'
		);

		expect(await response.text()).toBe('got 1');
	});
});

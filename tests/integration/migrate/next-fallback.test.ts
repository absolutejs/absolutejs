import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { linkNodeModules } from '../../helpers/fileRoutesFixture';
import { planNextConversion } from '../../../src/migrate/next/plan';

/* The App Router fallback (docs/NEXTJS_MIGRATION_PLAN.md), converted and
 * served: a route whose server components cannot all be plain components
 * renders on the server with no page JavaScript, its async components as
 * they were, and its `'use client'` components hydrate as islands — one
 * of them holding server content (`children`) in a slot. An async page
 * that calls `notFound()` or `redirect()` while it renders answers with a
 * 404 or a redirect. A route that needs none of it hydrates as before. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PORT = 4531;
const READY_ATTEMPTS = 240;
const READY_INTERVAL_MS = 250;
const CLICK_ATTEMPTS = 40;

const NEXT_APP: Record<string, string> = {
	'package.json': JSON.stringify({
		dependencies: {
			next: '15.0.0',
			react: '19.0.0',
			'react-dom': '19.0.0'
		},
		name: 'next-fallback-app',
		private: true,
		scripts: { build: 'next build', dev: 'next dev' }
	}),
	'src/app/about/page.tsx': `import { Counter } from '../counter';

export default function About() {
	return <main id="about"><Counter start={5} /></main>;
}
`,
	'src/app/actions.ts': `'use server';
import { revalidatePath } from 'next/cache';
import { addTodoItem } from '../lib/todos';

export async function addTodo(formData: FormData) {
	addTodoItem(String(formData.get('title')));
	revalidatePath('/');
}

export const like = async (count: number) => count + 1;

export async function bump(previous: number) {
	return previous + 1;
}

export async function slowAdd(formData: FormData) {
	await new Promise((done) => setTimeout(done, 300));
	addTodoItem(String(formData.get('title')));
	revalidatePath('/');
}
`,
	'src/app/bump.tsx': `'use client';
import { useActionState } from 'react';
import { bump } from './actions';

export const Bump = () => {
	const [count, bumpAction] = useActionState(bump, 0);

	return (
		<form action={bumpAction}>
			<button id="bump" type="submit">bumped {count}</button>
		</form>
	);
};
`,
	'src/app/client-form.tsx': `'use client';
import { useFormStatus } from 'react-dom';
import { slowAdd } from './actions';

const Submit = () => {
	const { pending } = useFormStatus();

	return <button id="client-add" type="submit">{pending ? 'Saving' : 'Add here'}</button>;
};

export const ClientForm = () => (
	<form id="client-form" action={slowAdd}>
		<input id="client-title" name="title" />
		<Submit />
	</form>
);
`,
	'src/app/counter.tsx': `'use client';
import { useState } from 'react';

export const Counter = ({ start }: { start: number }) => {
	const [count, setCount] = useState(start);

	return <button id="counter" onClick={() => setCount(count + 1)}>count {count}</button>;
};
`,
	'src/app/feed.tsx': `export async function Feed() {
	const items = await new Promise<string[]>((done) => setTimeout(() => done(['FEED_ITEM']), 5));

	return <ul id="feed">{items.map((item) => <li key={item}>{item}</li>)}</ul>;
}
`,
	'src/app/layout.tsx': `export default function RootLayout({ children }: { children: React.ReactNode }) {
	return <html lang="en"><head><title>Fallback</title></head><body>{children}</body></html>;
}
`,
	'src/app/like.tsx': `'use client';
import { useState } from 'react';
import { like } from './actions';

export const LikeButton = () => {
	const [likes, setLikes] = useState(0);

	return <button id="like" onClick={async () => setLikes(await like(likes))}>likes {likes}</button>;
};
`,
	'src/app/page.tsx': `import Panel from '@/components/Panel';
import { addTodo } from './actions';
import { Bump } from './bump';
import { ClientForm } from './client-form';
import { Counter } from './counter';
import { Feed } from './feed';
import { LikeButton } from './like';
import reset from './reset';
import { Todos } from './todos';

export default function Home() {
	return (
		<main id="home">
			<Panel title="Feed"><Feed /></Panel>
			<Counter start={1} />
			<Todos />
			<form action={addTodo}>
				<input id="title" name="title" />
				<button id="add" type="submit">Add</button>
			</form>
			<LikeButton />
			<ClientForm />
			<Bump />
			<form action={reset}>
				<input name="title" />
			</form>
		</main>
	);
}
`,
	'src/app/posts/[slug]/page.tsx': `import { notFound, redirect } from 'next/navigation';
import { addTodoItem } from '../../../lib/todos';

const SEPARATOR = ':';
const notes: string[] = [];
let saves = 0;

export default async function Post({ params }: { params: Promise<{ slug: string }> }) {
	const { slug } = await params;
	if (slug === 'missing') notFound();
	if (slug === 'old') redirect('/');
	if (slug === 'empty') return null;
	const tagged = (text: string) => \`\${slug}\${SEPARATOR}\${text}\`;
	async function note(formData: FormData) {
		'use server';
		notes.push(String(formData.get('note')));
		saves += 1;
		addTodoItem(tagged(String(formData.get('note'))));
	}

	return (
		<main>
			<h1 id="post">POST_{slug}</h1>
			<p id="notes">notes {notes.length} saves {saves}</p>
			<form action={note}>
				<input id="note" name="note" />
				<button id="save" type="submit">Save</button>
			</form>
		</main>
	);
}
`,
	'src/app/reset.ts': `'use server';
import { addTodoItem } from '../lib/todos';

export default async function reset(formData: FormData) {
	addTodoItem(\`RESET_\${String(formData.get('title'))}\`);
}
`,
	'src/app/todos.tsx': `import { getTodos } from '../lib/todos';

export async function Todos() {
	const todos = await getTodos();

	return <ul id="todos">{todos.map((todo) => <li key={todo}>{todo}</li>)}</ul>;
}
`,
	'src/components/Panel.tsx': `'use client';
import { useState } from 'react';

export default function Panel({ children, title }: { children: React.ReactNode; title: string }) {
	const [open, setOpen] = useState(true);

	return (
		<section>
			<button id="toggle" onClick={() => setOpen(!open)}>{title}</button>
			{open ? children : null}
		</section>
	);
}
`,
	'src/lib/todos.ts': `const todos: string[] = [];

export const getTodos = async () => [...todos];
export const addTodoItem = (title: string) => {
	todos.push(title);
};
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			jsx: 'preserve',
			paths: { '@/*': ['./src/*'] },
			strict: true
		},
		include: ['src']
	})
};

type Page = { body: string; location: string | null; status: number };

const get = async (path: string) => {
	const response = await fetch(`http://localhost:${PORT}${path}`, {
		redirect: 'manual'
	});
	const page: Page = {
		body: await response.text(),
		location: response.headers.get('location'),
		status: response.status
	};

	return page;
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;

const writeConverted = async () => {
	const files = new Map(Object.entries(NEXT_APP));
	const plan = planNextConversion({
		elysiaVersion: '2.0.0',
		files,
		frameworkVersion: '1.0.0'
	});
	for (const path of plan.deletes) files.delete(path);
	for (const [path, text] of Object.entries(plan.writes))
		files.set(path, text);
	await Promise.all(
		[...files].map(async ([path, text]) => {
			const target = join(root, path);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, text);
		})
	);

	return plan;
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-next-fallback-'));
	await writeConverted();
	await linkNodeModules(root);
	server = Bun.spawn(
		[
			'bun',
			CLI_ENTRY,
			'start',
			'src/backend/server.ts',
			'--outdir',
			'start-build'
		],
		{
			cwd: root,
			env: {
				...process.env,
				ABSOLUTE_SECRET: 'next-fallback-test-secret',
				FORCE_COLOR: '0',
				NODE_ENV: 'production',
				PORT: String(PORT),
				TELEMETRY_OFF: '1'
			},
			stderr: 'pipe',
			stdout: 'pipe'
		}
	);
	for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
		const status = await get('/about')
			.then((page) => page.status)
			.catch(() => 0);
		if (status === 200) return;
		await Bun.sleep(READY_INTERVAL_MS);
	}
	server.kill();
	const output =
		server.stdout instanceof ReadableStream
			? await new Response(server.stdout).text()
			: '';
	throw new Error(`timed out waiting for the converted app\n${output}`);
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

describe('a converted Next.js app, through the fallback', () => {
	test('the route renders on the server only, its async component kept and its client components as islands', async () => {
		const home = await get('/');
		expect(home.status).toBe(200);
		expect(home.body).toContain(
			'<meta name="absolute-page" content="server-only">'
		);
		expect(home.body).toContain('<li>FEED_ITEM</li>');
		expect(home.body).toContain(
			'data-component="ComponentsPanel" data-framework="react"'
		);
		expect(home.body).toContain(
			'data-component="Counter" data-framework="react"'
		);
		// The Feed is the panel's slot content, rendered in the page's tree.
		expect(home.body).toContain(
			'data-absolute-slot-name="children"><ul id="feed"><li>FEED_ITEM</li></ul>'
		);
		expect(home.body).not.toContain('__INITIAL_PROPS__');
	});

	test("a server action's form posts without JavaScript, and the page shows its result", async () => {
		const response = await fetch(
			`http://localhost:${PORT}/_next/action/app-actions/addTodo`,
			{
				body: 'title=FROM_POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					referer: `http://localhost:${PORT}/`
				},
				method: 'POST',
				redirect: 'manual'
			}
		);
		expect(response.status).toBe(303);
		const home = await get('/');
		expect(home.body).toContain('<li>FROM_POST</li>');
		expect(home.body).toContain(
			'action="/_next/action/app-actions/addTodo"'
		);
		expect(home.body).toContain('data-absolute-action=""');

		// A module's default export, routed as `default`.
		expect(home.body).toContain('action="/_next/action/app-reset/default"');
		const reset = await fetch(
			`http://localhost:${PORT}/_next/action/app-reset/default`,
			{
				body: 'title=DEFAULT',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					referer: `http://localhost:${PORT}/`
				},
				method: 'POST',
				redirect: 'manual'
			}
		);
		expect(reset.status).toBe(303);
		expect((await get('/')).body).toContain('<li>RESET_DEFAULT</li>');
	});

	test('an inline server action keeps what it captured, encrypted, and refuses it altered', async () => {
		const post = await get('/posts/hello');
		const action = /<form[^>]* action="([^"]+)"/
			.exec(post.body)?.[1]
			?.replaceAll('&amp;', '&');
		expect(action).toStartWith(
			'/_next/action/app-posts-slug-page-actions/note?'
		);
		const submit = (path: string) =>
			fetch(`http://localhost:${PORT}${path}`, {
				body: 'note=INLINE',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					referer: `http://localhost:${PORT}/posts/hello`
				},
				method: 'POST',
				redirect: 'manual'
			});
		expect((await submit(action ?? '')).status).toBe(303);
		expect((await get('/')).body).toContain('<li>hello:INLINE</li>');
		// The page and the action share one list, as before they moved apart.
		// A count the action assigns again: the page reads the new value.
		expect((await get('/posts/hello')).body).toContain(
			'notes <!-- -->1<!-- --> saves <!-- -->1'
		);

		const altered = new URL(action ?? '', 'http://localhost');
		// Encrypted: the page cannot read what was captured, nor change it.
		expect(action).not.toContain('hello');
		const sealed = altered.searchParams.get('e') ?? '';
		altered.searchParams.set(
			'e',
			`${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`
		);
		const refused = await submit(`${altered.pathname}${altered.search}`);
		expect(refused.status).toBe(403);
		expect((await get('/')).body).not.toContain('other:INLINE');
	});

	test("a client component's form renders posting to the action, so it works before hydration", async () => {
		const home = await get('/');
		const form =
			/<form[^>]*id="client-form"[^>]*>/.exec(home.body)?.[0] ?? '';
		expect(form).toContain('action="/_next/action/app-actions/slowAdd"');
		expect(form).toContain('method="POST"');
		// React writes encType; HTML reads attribute names in any case.
		expect(form.toLowerCase()).toContain('enctype="multipart/form-data"');
	});

	test('useActionState without JavaScript: the form posts, and the page comes back showing the result', async () => {
		const home = await get('/');
		const form =
			/<form[^>]*action="([^"]*bump[^"]*)"[^>]*>([\s\S]*?)<\/form>/.exec(
				home.body
			);
		const action = form?.[1]?.replaceAll('&amp;', '&') ?? '';
		const key = /name="\$ACTION_KEY" value="([^"]+)"/.exec(
			form?.[2] ?? ''
		)?.[1];
		expect(action).toStartWith('/_next/action/app-actions/bump?');
		expect(key).toBeDefined();
		const body = new FormData();
		body.append('$ACTION_KEY', key ?? '');
		const posted = await fetch(`http://localhost:${PORT}${action}`, {
			body,
			headers: { referer: `http://localhost:${PORT}/` },
			method: 'POST',
			redirect: 'manual'
		});
		expect(posted.status).toBe(303);
		const flash = posted.headers
			.getSetCookie()
			.map((cookie) => cookie.split(';')[0])
			.join('; ');
		const back = await fetch(`http://localhost:${PORT}/`, {
			headers: { cookie: flash }
		});
		const page = await back.text();
		expect(page).toContain('bumped <!-- -->1');
		expect(page).toContain('__ABSOLUTE_REACT_FORM_STATE__');
	});

	test('useActionState in a browser: with JavaScript off it posts and shows the result; hydrating keeps it', async () => {
		const plain = await openPage(`http://localhost:${PORT}/`, {
			javaScriptEnabled: false
		});
		try {
			// The post, then the redirect back: wait for the page it lands on.
			await Promise.all([
				plain.page.waitForEvent('load'),
				plain.page.locator('#bump').click()
			]);
			expect(await plain.page.locator('#bump').textContent()).toBe(
				'bumped 1'
			);
		} finally {
			await plain.close();
		}

		// The result is a one-shot cookie: post again for the hydration check.
		const home = await get('/');
		const form =
			/<form[^>]*action="([^"]*bump[^"]*)"[^>]*>([\s\S]*?)<\/form>/.exec(
				home.body
			);
		const body = new FormData();
		body.append(
			'$ACTION_KEY',
			/name="\$ACTION_KEY" value="([^"]+)"/.exec(form?.[2] ?? '')?.[1] ??
				''
		);
		const posted = await fetch(
			`http://localhost:${PORT}${form?.[1]?.replaceAll('&amp;', '&') ?? ''}`,
			{
				body,
				headers: { referer: `http://localhost:${PORT}/` },
				method: 'POST',
				redirect: 'manual'
			}
		);
		const cookies = posted.headers.getSetCookie().map((cookie) => {
			const [pair = ''] = cookie.split(';');
			const separator = pair.indexOf('=');

			return {
				name: pair.slice(0, separator),
				url: `http://localhost:${PORT}/`,
				value: pair.slice(separator + 1)
			};
		});

		const { close, page } = await openPage('about:blank');
		try {
			await page.context().addCookies(cookies);
			await page.goto(`http://localhost:${PORT}/`);
			await page.waitForFunction(() =>
				Object.keys(document.querySelector('#bump') ?? {}).some((key) =>
					key.startsWith('__react')
				)
			);
			// Hydrated with the result, not back to the initial state.
			expect(await page.locator('#bump').textContent()).toBe('bumped 1');
			await page.locator('#bump').click();
			await page.waitForFunction(
				() =>
					document.querySelector('#bump')?.textContent === 'bumped 2'
			);
		} finally {
			await close();
		}
	});

	test('in the browser a client form is React-driven: pending while it runs, reset after; useActionState keeps its state', async () => {
		const { close, page } = await openPage(`http://localhost:${PORT}/`);
		try {
			const bumpButton = page.locator('#bump');
			// Before the island hydrates a click posts the form: wait for React.
			await page.waitForFunction(() =>
				Object.keys(document.querySelector('#bump') ?? {}).some((key) =>
					key.startsWith('__react')
				)
			);
			await bumpButton.click();
			await page.waitForFunction(
				() =>
					document.querySelector('#bump')?.textContent === 'bumped 1'
			);
			await bumpButton.click();
			await page.waitForFunction(
				() =>
					document.querySelector('#bump')?.textContent === 'bumped 2'
			);

			await page.evaluate(() => {
				const button = document.querySelector('#client-add');
				const seen: string[] = [];
				Reflect.set(window, '__seen', seen);
				if (button)
					new MutationObserver(() =>
						seen.push(button.textContent ?? '')
					).observe(button, {
						characterData: true,
						childList: true,
						subtree: true
					});
			});
			await page.locator('#client-title').fill('FROM_CLIENT_FORM');
			await page.locator('#client-add').click();
			await page.waitForFunction(() =>
				[...document.querySelectorAll('#todos li')].some(
					(item) => item.textContent === 'FROM_CLIENT_FORM'
				)
			);
			const seen = await page.evaluate(() =>
				Reflect.get(window, '__seen')
			);
			expect(seen).toContain('Saving');
			expect(await page.locator('#client-title').inputValue()).toBe('');
		} finally {
			await close();
		}
	});

	test('in the browser a server action submits in place, and an island calls one', async () => {
		const { close, page } = await openPage(`http://localhost:${PORT}/`);
		try {
			const likeButton = page.locator('#like');
			// A click before the island hydrates is lost: click until one lands.
			for (let attempt = 0; attempt < CLICK_ATTEMPTS; attempt += 1) {
				if ((await likeButton.textContent()) !== 'likes 0') break;
				await likeButton.click();
				await Bun.sleep(READY_INTERVAL_MS);
			}
			expect(await likeButton.textContent()).not.toBe('likes 0');

			await page.locator('#title').fill('FROM_BROWSER');
			await page.locator('#add').click();
			await page.waitForFunction(() =>
				[...document.querySelectorAll('#todos li')].some(
					(item) => item.textContent === 'FROM_BROWSER'
				)
			);
			// In place: the island kept its state through the refresh.
			expect(await likeButton.textContent()).not.toBe('likes 0');
		} finally {
			await close();
		}
	});

	test('a page that hydrates without the fallback still does', async () => {
		const about = await get('/about');
		expect(about.status).toBe(200);
		expect(about.body).toContain('count <!-- -->5');
		expect(about.body).not.toContain('content="server-only"');
		expect(about.body).not.toContain('data-island');
	});

	test('an async page that cannot hoist: notFound() and redirect() while it renders', async () => {
		const post = await get('/posts/hello');
		expect(post.status).toBe(200);
		expect(post.body).toContain('POST_<!-- -->hello');
		expect(post.body).toContain('content="server-only"');
		expect((await get('/posts/missing')).status).toBe(404);
		const old = await get('/posts/old');
		expect(old.status).toBe(307);
		expect(old.location).toBe('/');
	});

	test('in the browser the islands hydrate, and the slot keeps its content', async () => {
		const { close, page } = await openPage(`http://localhost:${PORT}/`);
		try {
			const counter = page.locator('#counter');
			// A click before the island hydrates is lost: click until one lands.
			for (let attempt = 0; attempt < CLICK_ATTEMPTS; attempt += 1) {
				if ((await counter.textContent()) !== 'count 1') break;
				await counter.click();
				await Bun.sleep(READY_INTERVAL_MS);
			}
			const landed = Number(
				(await counter.textContent())?.replace('count ', '')
			);
			expect(landed).toBeGreaterThan(1);
			await counter.click();
			await page.waitForFunction(
				(expected) =>
					document.querySelector('#counter')?.textContent ===
					`count ${expected}`,
				landed + 1
			);

			const toggle = page.locator('#toggle');
			await toggle.click();
			await page.waitForFunction(
				() => document.querySelector('#feed') === null
			);
			await toggle.click();
			await page.waitForFunction(
				() =>
					document.querySelector('#feed li')?.textContent ===
					'FEED_ITEM'
			);
		} finally {
			await close();
		}
	});
});

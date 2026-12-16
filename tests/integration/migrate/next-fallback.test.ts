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
	'src/app/page.tsx': `import Panel from '@/components/Panel';
import { Counter } from './counter';
import { Feed } from './feed';

export default function Home() {
	return (
		<main id="home">
			<Panel title="Feed"><Feed /></Panel>
			<Counter start={1} />
		</main>
	);
}
`,
	'src/app/posts/[slug]/page.tsx': `import { notFound, redirect } from 'next/navigation';

export default async function Post({ params }: { params: Promise<{ slug: string }> }) {
	const { slug } = await params;
	if (slug === 'missing') notFound();
	if (slug === 'old') redirect('/');
	if (slug === 'empty') return null;

	return <h1 id="post">POST_{slug}</h1>;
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

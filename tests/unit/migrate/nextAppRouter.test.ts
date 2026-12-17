import { describe, expect, test } from 'bun:test';
import { planNextConversion } from '../../../src/migrate/next/plan';

const plan = (files: Record<string, string>) =>
	planNextConversion({
		elysiaVersion: '2.0.0',
		files: new Map(Object.entries(files)),
		frameworkVersion: '1.0.0'
	});

describe('the App Router conversion', () => {
	const result = plan({
		'app/api/hello/route.ts': `import { NextResponse } from 'next/server';
export async function GET() { return NextResponse.json({ hello: 'world' }); }
`,
		'app/blog/[slug]/page.tsx': `import { notFound } from 'next/navigation';
import { getPost, getSlugs } from '../../../lib/posts';

export async function generateStaticParams() {
  return (await getSlugs()).map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return { title: slug };
}

export default async function Post({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return <article><h1>{post.title}</h1><p>{slug}</p></article>;
}
`,
		'app/counter.tsx': `'use client';
import { useState } from 'react';
export const Counter = () => { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; };
`,
		'app/globals.css': 'body { margin: 0 }',
		'app/layout.tsx': `import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = { title: { default: 'Site', template: '%s | Site' } };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
		'app/page.tsx': `import { Counter } from './counter';
export default function Home() { return <main><Counter /></main>; }
`,
		'lib/posts.ts':
			'export const getPost = async (slug: string) => ({ title: slug }); export const getSlugs = async () => ["a"];',
		'package.json': JSON.stringify({
			dependencies: { next: '15.0.0', react: '19.0.0' },
			scripts: { build: 'next build' }
		}),
		'tsconfig.json': '{ "compilerOptions": { "jsx": "preserve" } }'
	});

	test('pages, layouts and components land where the file router reads them', () => {
		expect(Object.keys(result.writes)).toEqual(
			expect.arrayContaining([
				'routes/index.tsx',
				'routes/layout.tsx',
				'routes/layout.server.ts',
				'routes/_counter.tsx',
				'routes/blog/[slug]/index.tsx',
				'routes/blog/[slug]/index.server.ts',
				'server/app/api/hello/route.ts',
				'src/backend/server.ts'
			])
		);
		expect(result.copies['app/globals.css']).toBe('routes/globals.css');
		expect(result.writes['routes/index.tsx']).toContain(
			"from './_counter'"
		);
	});

	test("an async page's awaits move to load; the page renders what they returned", () => {
		const page = result.writes['routes/blog/[slug]/index.tsx'] ?? '';
		expect(page).not.toContain('async');
		expect(page).not.toContain('await');
		expect(page).toContain(
			'function Post({ post, slug }: NextLoadedProps<typeof load>)'
		);
		expect(page).toContain("import type { load } from './index.server';");
		const server =
			result.writes['routes/blog/[slug]/index.server.ts'] ?? '';
		expect(server).toContain('export const __nextLoad = async ({ params }');
		expect(server).toContain('const post = await getPost(slug);');
		expect(server).toContain('return { post, slug };');
		expect(server).toContain(
			"import { notFound } from '@absolutejs/absolute/next/navigation';"
		);
		expect(server).toContain("from '../../../lib/posts'");
		expect(server).toContain(
			'export const load = nextAppLoad(__nextLoad, ROUTE);'
		);
		expect(server).toContain(
			'export const entries = fromGenerateStaticParams(generateStaticParams);'
		);
		expect(server).toContain(
			'export const metadata = fromNextMetadata(generateMetadata, ROUTE);'
		);
	});

	test('layout metadata moves to the layout server module', () => {
		expect(result.writes['routes/layout.tsx']).not.toContain('metadata');
		expect(result.writes['routes/layout.server.ts']).toContain(
			'export const metadata = fromNextMetadata(nextMetadata, ROUTE);'
		);
	});

	test('route handlers are mounted per method', () => {
		expect(result.writes['src/backend/server.ts']).toContain(
			`.get("/api/hello", nextRouteHandler(appRoute0.GET, { pattern: "/api/hello" }))`
		);
		expect(result.writes['server/app/api/hello/route.ts']).toContain(
			"from '@absolutejs/absolute/next/server'"
		);
	});

	test('tsconfig path aliases follow a move and stay aliases', () => {
		const aliased = plan({
			'package.json': '{}',
			'src/app/_components/container.tsx':
				'export const Container = () => null;',
			'src/app/page.tsx':
				"import { Container } from '@/app/_components/container';\nimport { util } from '@/lib/util';\nexport default function P() { return <Container />; }",
			'src/lib/util.ts': 'export const util = 1;',
			'tsconfig.json':
				'{ // comment\n "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }'
		});
		expect(aliased.writes['src/routes/index.tsx']).toContain(
			"from '@/routes/_components/container'"
		);
		expect(aliased.writes['src/routes/index.tsx']).toContain(
			"from '@/lib/util'"
		);
	});

	test("Panda's and Tailwind's scan globs follow app/ to routes/", () => {
		const scanned = plan({
			'app/layout.tsx':
				'export default function L({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }',
			'app/page.tsx': 'export default function P() { return <p>Hi</p>; }',
			'package.json': '{}',
			'panda.config.ts':
				'export default { include: ["./app/**/*.{js,jsx,ts,tsx}"] };',
			'tailwind.config.ts':
				"export default { content: ['./src/app/**/*.tsx', 'components/**/*.tsx'] };"
		});
		expect(scanned.writes['panda.config.ts']).toContain(
			'"./{app,routes}/**/*.{js,jsx,ts,tsx}"'
		);
		expect(scanned.writes['tailwind.config.ts']).toContain(
			"'./src/{app,routes}/**/*.tsx', 'components/**/*.tsx'"
		);
	});

	test('a page whose server modules read the disk renders on the server only', () => {
		const onDisk = plan({
			'app/page.tsx':
				"import { getAllPosts } from '../lib/api';\nexport default function Index() { const posts = getAllPosts(); return <ul>{posts.map((post) => <li key={post}>{post}</li>)}</ul>; }",
			'lib/api.ts':
				"import fs from 'fs';\nexport const getAllPosts = () => fs.readdirSync(process.cwd() + '/_posts');",
			'package.json': '{}'
		});
		expect(
			onDisk.findings.find((entry) => entry.file === 'app/page.tsx')
				?.message
		).toContain('lib/api.ts imports `fs`');
		expect(onDisk.writes['routes/index.server.ts']).toContain(
			"export const client = 'none';"
		);
	});

	test('an async component below a page: the route renders on the server only, its client components as islands', () => {
		const deep = plan({
			'app/about/page.tsx':
				"import { Counter } from '../counter';\nexport default function About() { return <Counter start={2} />; }",
			'app/counter.tsx':
				"'use client';\nimport { useState } from 'react';\nexport const Counter = ({ start }: { start: number }) => { const [n, setN] = useState(start); return <button onClick={() => setN(n + 1)}>{n}</button>; };\nexport const STEP = 1;",
			'app/feed.tsx':
				'export async function Feed() { const items: string[] = await fetch("x").then((r) => r.json()); return <ul>{items.map((i) => <li key={i}>{i}</li>)}</ul>; }',
			'app/page.tsx':
				"import { Counter } from './counter';\nimport { Feed } from './feed';\nimport Panel from '@/components/Panel';\nexport default function P() { return <main><Panel title=\"Feed\"><Feed /></Panel><Counter start={1} /></main>; }",
			'components/Panel.tsx':
				"'use client';\nimport { useState } from 'react';\nimport { Counter } from '../app/counter';\nexport default function Panel({ children, title }: { children: React.ReactNode; title: string }) { const [open, setOpen] = useState(true); return <section><h2 onClick={() => setOpen(!open)}>{title}</h2>{open ? children : null}<Counter start={0} /></section>; }",
			'package.json': '{}',
			'tsconfig.json':
				'{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }'
		});
		const finding = deep.findings.find(
			(entry) => entry.file === 'app/page.tsx'
		);
		expect(finding?.severity).toBe('converted');
		expect(finding?.message).toContain(
			'app/feed.tsx has an async component'
		);
		expect(
			deep.findings.some((entry) =>
				entry.message.includes('Server Components')
			)
		).toBe(false);

		// The route: no page JavaScript, its async component kept.
		expect(deep.writes['routes/index.server.ts']).toContain(
			"export const client = 'none';"
		);
		expect(deep.writes['routes/index.server.ts']).toContain(
			'export const load = nextServerOnlyLoad(ROUTE);'
		);
		expect(deep.writes['routes/_feed.tsx']).toContain(
			'export async function Feed()'
		);

		// Its server modules render the islands; the alias stays an alias.
		const page = deep.writes['routes/index.tsx'];
		expect(page).toContain("from './_counter.island'");
		expect(page).toContain("from '@/components/Panel.island'");

		// The island modules: typed as the originals, with the registry's entries.
		const counter = deep.writes['routes/_counter.island.tsx'];
		expect(counter).toContain("import * as Client from './_counter';");
		expect(counter).toContain(
			'export const Counter = nextIsland<ComponentProps<typeof Client.Counter>>("Counter");'
		);
		expect(counter).toContain("export { STEP } from './_counter';");
		expect(counter).toContain(
			'export const islandCounter = nextIslandComponent(Client.Counter);'
		);
		expect(deep.writes['components/Panel.island.tsx']).toContain(
			'export default nextIsland<ComponentProps<typeof Client.default>>("ComponentsPanel");'
		);
		expect(deep.writes['islandRegistry.ts']).toBe(
			[
				"import { defineIslandRegistry } from '@absolutejs/absolute/islands';",
				"import { islandDefault as ComponentsPanel } from './components/Panel.island';",
				"import { islandCounter as Counter } from './routes/_counter.island';",
				'',
				'export const islandRegistry = defineIslandRegistry({',
				'\treact: { ComponentsPanel, Counter }',
				'});',
				''
			].join('\n')
		);
		expect(deep.writes['absolute.config.ts']).toContain(
			"islands: { registry: './islandRegistry.ts' }"
		);

		// Client modules and pages that hydrate import the originals.
		expect(deep.writes['components/Panel.tsx']).toContain(
			"from '../routes/_counter'"
		);
		expect(deep.writes['routes/about/index.tsx']).toContain(
			"from '../_counter'"
		);
		expect(deep.writes['routes/about/index.server.ts']).not.toContain(
			'client'
		);
	});

	test('an async layout, or an async page that cannot hoist, renders on the server only', () => {
		const layout = plan({
			'app/layout.tsx':
				'export default async function L({ children }: { children: React.ReactNode }) { const nav = await fetch("x").then((r) => r.text()); return <html><body><nav>{nav}</nav>{children}</body></html>; }',
			'app/page.tsx':
				'export default function P() { return <p>home</p>; }',
			'package.json': '{}'
		});
		expect(layout.writes['routes/index.server.ts']).toContain(
			"export const client = 'none';"
		);
		expect(layout.writes['routes/layout.tsx']).toContain(
			'export default async function L'
		);

		const early = plan({
			'app/page.tsx':
				'export default async function P() { const x = await f(); if (!x) return null; return <p>{x}</p>; }',
			'package.json': '{}'
		});
		expect(early.writes['routes/index.server.ts']).toContain(
			"export const client = 'none';"
		);
		expect(early.writes['routes/index.tsx']).toContain('async function P');
		// Nothing to make an island of: no registry.
		expect(early.writes['absolute.config.ts']).not.toContain('islands');
	});

	test('inline server actions: moved to a module, what they capture bound and signed, the route server-only', () => {
		const converted = plan({
			'app/[id]/page.tsx': [
				"import { revalidatePath } from 'next/cache';",
				"import { removeTodo } from '../../lib/todos';",
				'let hits = 0;',
				'export default async function Page({ params }: { params: Promise<{ id: string }> }) {',
				'\tconst { id } = await params;',
				'\tasync function remove(formData: FormData) {',
				"\t\t'use server';",
				"\t\tawait removeTodo(id, String(formData.get('why')));",
				"\t\trevalidatePath('/');",
				'\t}',
				"\treturn <main><form action={remove}><button /></form><form action={async () => { 'use server'; hits += 1; }} /></main>;",
				'}'
			].join('\n'),
			'lib/todos.ts':
				'export const removeTodo = async (id: string, why: string) => {};',
			'package.json': '{}',
			'tsconfig.json': '{}'
		});
		expect(converted.writes['routes/[id]/page.actions.ts']).toBe(
			[
				"'use server';",
				'',
				'// Moved by the Next.js conversion from page.tsx: its inline server actions, with what they captured first.',
				"import { revalidatePath } from '@absolutejs/absolute/next/cache';",
				"import { removeTodo } from '../../lib/todos';",
				"import { hits, setHits } from './page.shared';",
				'',
				'export async function remove(id: string, formData: FormData) {',
				"\tawait removeTodo(id, String(formData.get('why')));",
				"\trevalidatePath('/');",
				'}',
				'',
				'export async function inlineAction2() {',
				'\tsetHits(hits + 1);',
				'}',
				''
			].join('\n')
		);
		const page = converted.writes['routes/[id]/index.tsx'];
		expect(page).toContain('const remove = nextCapture(removeAction, id);');
		expect(page).toContain('<form {...nextForm(remove)}>');
		expect(page).toContain("from './_page.actions.action'");
		expect(page).not.toContain('removeTodo');
		expect(converted.writes['routes/[id]/index.server.ts']).toContain(
			"export const client = 'none';"
		);
		// A variable the file assigns again moves with a setter.
		expect(converted.writes['routes/[id]/page.shared.ts']).toContain(
			'export let hits = 0;\n\nexport const setHits = (value: typeof hits) => (hits = value);'
		);
		expect(
			converted.findings.some((finding) => finding.severity === 'manual')
		).toBe(false);
	});

	test("inline server actions: the file's code and constants copied, its state shared, the component's functions brought along", () => {
		const converted = plan({
			'app/page.tsx': [
				"const PREFIX = 'p-';",
				"const LABELS = { a: 'A' } as const;",
				'type Note = { text: string };',
				'function clamp(n: number) { return Math.min(n, 3); }',
				'export const cache = new Map<string, Note>();',
				'export default function Page() {',
				"\tconst id = 'x';",
				'\tconst label = (n: number) => `${PREFIX}${LABELS.a}${clamp(n)}${id}`;',
				'\tasync function save(formData: FormData) {',
				"\t\t'use server';",
				"\t\tcache.set(id, { text: label(Number(formData.get('n'))) });",
				'\t}',
				'\treturn <form action={save} />;',
				'}'
			].join('\n'),
			'package.json': '{}',
			'README.md': '# Shop\n',
			'tsconfig.json': '{}'
		});
		expect(converted.writes['routes/page.shared.ts']).toBe(
			[
				'// Moved by the Next.js conversion from page.tsx: its state, which it shares with its inline server actions.',
				'',
				'type Note = { text: string };',
				'',
				'export const cache = new Map<string, Note>();',
				''
			].join('\n')
		);
		const actions = converted.writes['routes/page.actions.ts'];
		expect(actions).toContain("import { cache } from './page.shared';");
		expect(actions).toContain("const PREFIX = 'p-';");
		expect(actions).toContain("const LABELS = { a: 'A' } as const;");
		expect(actions).toContain('function clamp(n: number)');
		expect(actions).toContain(
			'export async function save(id: string, formData: FormData) {\n\tconst label = (n: number) =>'
		);
		const page = converted.writes['routes/index.tsx'];
		expect(page).toContain("import { cache } from './page.shared';");
		expect(page).toContain('export { cache };');
		expect(page).not.toContain('new Map');
		expect(page).toContain('nextCapture(saveAction, id)');
		expect(converted.writes['.env.example']).toContain('ABSOLUTE_SECRET=');
		expect(converted.writes['README.md']).toStartWith(
			'# Shop\n\n## ABSOLUTE_SECRET'
		);
	});

	test('a page whose inline actions all move renders on the server only, as their signing needs', () => {
		const converted = plan({
			'app/page.tsx':
				"export default function Page() { const id = 'a'; async function go() { 'use server'; console.log(id); } return <form action={go} />; }",
			'package.json': '{}',
			'tsconfig.json': '{}'
		});
		expect(converted.writes['routes/index.tsx']).toContain(
			'nextCapture(goAction, id)'
		);
		expect(converted.writes['routes/index.server.ts']).toContain(
			"export const client = 'none';"
		);
	});

	test("a 'use server' module's default export: routed as default, its stand-in a default export", () => {
		const converted = plan({
			'app/page.tsx':
				"import reset from './reset';\nexport default function P() { return <form action={reset}><button>Reset</button></form>; }",
			'app/reset.ts':
				"'use server';\nexport default async function reset(formData: FormData) { console.log(formData.get('x')); }",
			'package.json': '{}',
			'tsconfig.json': '{}'
		});
		expect(converted.writes['routes/_reset.action.ts']).toContain(
			'export default nextAction<typeof Server.default>("/_next/action/app-reset/default");'
		);
		const page = converted.writes['routes/index.tsx'];
		expect(page).toContain("import reset from './_reset.action';");
		// A page that hydrates keeps its action function: React calls it.
		expect(page).toContain('<form action={reset}>');
		expect(
			converted.findings.some((finding) => finding.severity === 'manual')
		).toBe(false);
	});

	test('server actions: form routes in the server entry, stand-ins where pages and components import them', () => {
		const converted = plan({
			'app/actions.ts':
				"'use server';\nimport { revalidatePath } from 'next/cache';\nexport async function addTodo(formData: FormData) { revalidatePath('/'); }\nexport const like = async (id: string) => id.length;\nexport const LIMIT = 3;",
			'app/like.tsx':
				"'use client';\nimport { like } from './actions';\nexport const Like = () => <button onClick={() => like('a')}>like</button>;",
			'app/page.tsx':
				"import { addTodo } from './actions';\nimport * as actions from './actions';\nimport { Like } from './like';\nexport default function P({ id }: { id: string }) { return <main><form action={addTodo}><button>Add</button></form><form action={actions.addTodo.bind(null, id)}><button formAction={addTodo}>Go</button></form><Like /></main>; }",
			'lib/run.ts':
				"import { addTodo } from '../app/actions';\nexport const run = () => addTodo(new FormData());",
			'package.json': '{}',
			'tsconfig.json': '{}'
		});
		expect(converted.writes['routes/_actions.action.ts']).toBe(
			[
				"/* Generated by the Next.js conversion: actions.ts's server actions where",
				' * the app calls them. They run on the server, through the routes the server',
				' * entry mounts (nextServerActions). */',
				"import { nextAction } from '@absolutejs/absolute/next/action';",
				"import type * as Server from './actions';",
				'',
				'export const addTodo = nextAction<typeof Server.addTodo>("/_next/action/app-actions/addTodo");',
				'export const like = nextAction<typeof Server.like>("/_next/action/app-actions/like");',
				''
			].join('\n')
		);
		const page = converted.writes['routes/index.tsx'];
		// The page hydrates, so its forms keep their action functions: the
		// stand-in renders them posting to the route ($$FORM_ACTION).
		expect(page).not.toContain('nextForm');
		expect(page).toContain('<form action={addTodo}>');
		expect(page).toContain(
			'<form action={actions.addTodo.bind(null, id)}>'
		);
		expect(page).toContain('formAction={addTodo}');
		expect(page).toContain("from './_actions.action'");
		expect(page).not.toContain("from './actions'");
		expect(converted.writes['routes/_like.tsx']).toContain(
			"from './_actions.action'"
		);
		// The server keeps the actions themselves.
		expect(
			converted.writes['lib/run.ts'] ?? "from '../app/actions'"
		).not.toContain('.action');
		const entry = converted.writes['src/backend/server.ts'];
		expect(entry).toContain(
			"import { nextServerActions } from '@absolutejs/absolute/next';"
		);
		expect(entry).toContain(
			"import * as nextActions0 from '../../routes/actions';"
		);
		expect(entry).toContain(
			'.use(nextServerActions({ "app-actions": nextActions0 }))'
		);
		expect(
			converted.findings.some(
				(finding) =>
					finding.file === 'app/actions.ts' &&
					finding.severity === 'converted'
			)
		).toBe(true);
	});
});

describe('App Router MDX', () => {
	test('page.mdx is the folder’s MDX route, and an imported .mdx is private content', () => {
		const result = plan({
			'app/blog/hello-world/page.mdx': '# Hello World\n',
			'app/layout.tsx':
				'export default function RootLayout({ children }) { return <html><body>{children}</body></html>; }\n',
			'app/message.mdx': '# MDX\n',
			'app/page.tsx':
				'import Content from "./message.mdx";\n\nexport default function Home() { return <Content />; }\n',
			'next.config.js':
				'const withMDX = require("@next/mdx")();\nmodule.exports = withMDX({ pageExtensions: ["ts", "tsx", "mdx"], experimental: { mdxRs: true } });\n',
			'package.json':
				'{ "dependencies": { "next": "16.0.0", "@next/mdx": "16.0.0" } }'
		});
		const copies = Object.entries(result.copies);
		expect(copies).toContainEqual([
			'app/blog/hello-world/page.mdx',
			'routes/blog/hello-world/index.mdx'
		]);
		expect(copies).toContainEqual([
			'app/message.mdx',
			'routes/_message.mdx'
		]);
		expect(result.writes['routes/index.tsx'] ?? '').toContain(
			'"./_message.mdx"'
		);
		expect(result.writes['package.json'] ?? '').toContain('"@mdx-js/mdx"');
		// The config only enabled MDX: nothing in it is left to do.
		expect(
			result.findings.filter(
				(finding) => finding.file === 'next.config.js'
			)
		).toEqual([]);
	});
});

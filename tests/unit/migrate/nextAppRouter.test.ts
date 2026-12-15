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

	test('an async component below a page is reported', () => {
		const deep = plan({
			'app/feed.tsx':
				'export async function Feed() { const items = await fetch("x").then((r) => r.json()); return <ul>{items.map((i: string) => <li key={i}>{i}</li>)}</ul>; }',
			'app/page.tsx':
				"import { Feed } from './feed';\nexport default function P() { return <Feed />; }",
			'package.json': '{}'
		});
		expect(
			deep.findings.some(
				(finding) =>
					finding.severity === 'manual' &&
					finding.file === 'app/feed.tsx'
			)
		).toBe(true);
	});

	test('an async page that returns early or uses server actions is reported, not rewritten', () => {
		const early = plan({
			'app/page.tsx':
				'export default async function P() { const x = await f(); if (!x) return null; return <p>{x}</p>; }',
			'package.json': '{}'
		});
		expect(
			early.findings.some((finding) =>
				finding.message.includes('returns early')
			)
		).toBe(true);
		expect(early.writes['routes/index.tsx']).toContain('async function P');
	});
});

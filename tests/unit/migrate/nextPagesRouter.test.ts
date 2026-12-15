import { describe, expect, test } from 'bun:test';
import { rebaseImports } from '../../../src/migrate/next/imports';
import { rewriteNextSource } from '../../../src/migrate/next/jsx';
import { planPagesRouterConversion } from '../../../src/migrate/next/pagesRouter';

const plan = (files: Record<string, string>) =>
	planPagesRouterConversion({ elysiaVersion: '2.0.0', files: new Map(Object.entries(files)), frameworkVersion: '0.20.0' });

describe('JSX and imports', () => {
	test('Link: the <a> child unwraps onto Link, Next-only props go, prefetch becomes a mode', () => {
		const { text } = rewriteNextSource('a.jsx', `import NextLink from 'next/link';
export const Nav = () => (
	<NextLink href="/about" passHref prefetch={false}>
		<a className="nav" title="About">About <b>us</b></a>
	</NextLink>
);`);
		expect(text).toContain(`import { Link as NextLink } from '@absolutejs/absolute/react/components';`);
		expect(text).toContain('<NextLink href="/about" prefetch="none" className="nav" title="About">');
		expect(text).toContain('About <b>us</b>');
		expect(text).not.toContain('<a ');
		expect(text).not.toContain('passHref');
	});

	test('Link: `as` becomes the href and an object href is formatted', () => {
		const { text } = rewriteNextSource('a.tsx', `import Link from 'next/link';
const a = <Link href="/post/[id]" as={\`/post/\${id}\`}>x</Link>;
const b = <Link href={{ pathname: '/blog/[slug]', query: { slug } }}>y</Link>;`);
		expect(text).toContain('<Link href={`/post/${id}`}>x</Link>');
		expect(text).toContain("href={formatNextUrl({ pathname: '/blog/[slug]', query: { slug } })}");
		expect(text).toContain(`import { formatNextUrl } from '@absolutejs/absolute/next/router';`);
	});

	test('next/head becomes a fragment; the rest of next/* moves to the framework; unsupported is reported', () => {
		const { findings, text } = rewriteNextSource('a.tsx', `import Head from 'next/head';
import { useRouter } from 'next/router';
import type { GetStaticProps } from 'next';
import { cookies } from 'next/headers';
export const A = () => <><Head><title>Hi</title></Head><p /></>;`);
		expect(text).not.toContain("from 'next/head'");
		expect(text).toContain('<><><title>Hi</title></><p /></>');
		expect(text).toContain(`from '@absolutejs/absolute/next/router'`);
		expect(text).toContain(`import type { GetStaticProps } from '@absolutejs/absolute/next'`);
		expect(findings.map((finding) => finding.message).join()).toContain('next/headers');
	});
});

describe('relative imports across moves', () => {
	test('a moved file and a file importing it both point at the new place', () => {
		const result = rebaseImports(
			[
				{ newPath: 'server/x/y.ts', oldPath: 'pages/api/y.ts', text: "import db from '../../lib/db';" },
				{ newPath: 'lib/use.ts', oldPath: 'lib/use.ts', text: "import { a } from '../pages/api/y';\nimport c from './c';" }
			],
			new Set(['pages/api/y.ts', 'lib/db.ts', 'lib/use.ts', 'lib/c.ts']),
			new Map([['pages/api/y.ts', 'server/x/y.ts']])
		);
		expect(result.get('server/x/y.ts')).toBeUndefined();
		expect(result.get('lib/use.ts')).toBe("import { a } from '../server/x/y';\nimport c from './c';");
	});
});

describe('the Pages Router conversion', () => {
	const project = {
		'next.config.js': 'module.exports = { reactStrictMode: true };',
		'package.json': JSON.stringify({ dependencies: { next: 'latest', react: '^18', 'react-dom': '^18' }, scripts: { build: 'next build', dev: 'next dev', start: 'next start' } }, null, 2),
		'pages/_app.tsx': "import '../styles.css';\nexport default function App({ Component, pageProps }) { return <Component {...pageProps} />; }",
		'pages/api/posts/[id].ts': "export default function handler(req, res) { res.json({ id: req.query.id }); }",
		'pages/blog/[slug].tsx': `import { InferGetStaticPropsType } from 'next';
import { posts } from '../../lib/posts';
import { Card } from '../../components/Card';

const toPost = (slug: string) => posts.find((post) => post.slug === slug);

export default function Post({ post }: InferGetStaticPropsType<typeof getStaticProps>) {
	return <Card>{post.title}</Card>;
}

export async function getStaticPaths() {
	return { fallback: false, paths: posts.map((post) => ({ params: { slug: post.slug } })) };
}

export const getStaticProps = async ({ params }) => ({ props: { post: toPost(params.slug) }, revalidate: 60 });
`,
		'pages/docs/[[...path]].js': 'export default () => <p>docs</p>;',
		'pages/index.js': "import Link from 'next/link';\nconst Home = () => <Link href=\"/blog/a\"><a>A</a></Link>;\nexport default Home;",
		'public/logo.png': '',
		'styles.css': 'body{}',
		'tsconfig.json': '{\n  "compilerOptions": { "jsx": "preserve", "plugins": [{ "name": "next" }] },\n  "include": ["next-env.d.ts", "**/*.tsx"]\n}'
	};
	const result = plan(project);

	test('pages move to routes with their data functions in .server.ts', () => {
		const page = result.writes['routes/blog/[slug].tsx'] ?? '';
		const server = result.writes['routes/blog/[slug].server.ts'] ?? '';
		expect(page).not.toContain('getStaticPaths()');
		expect(page).not.toContain('toPost');
		expect(page).not.toContain('lib/posts');
		expect(page).toContain("import { Card } from '../../components/Card';");
		expect(page).toContain("import type { getStaticProps } from './[slug].server';");
		expect(page).toContain('export default withNextPage(Post, "/blog/[slug]");');
		expect(server).toContain("import { posts } from '../../lib/posts';");
		expect(server).toContain('const toPost =');
		expect(server).toContain('export const load = fromGetStaticProps(getStaticProps, ROUTE);');
		expect(server).toContain('export const entries = fromGetStaticPaths(getStaticPaths, ROUTE);');
		expect(result.findings.some((finding) => finding.message.includes('revalidate'))).toBe(true);
	});

	test('a .js page becomes .jsx; an anonymous default export is wrapped; an optional catch-all also serves its own path', () => {
		expect(result.writes['routes/index.jsx']).toContain('<Link href="/blog/a">A</Link>');
		expect(result.writes['routes/index.jsx']).toContain('export default withNextPage(Home, "/");');
		expect(result.writes['routes/docs/[...path].jsx']).toContain('export default withNextPage(() => <p>docs</p>, "/docs/[[...path]]");');
		expect(result.writes['routes/docs/index.jsx']).toBe("export { default } from './[...path]';\n");
		expect(result.writes['routes/docs/[...path].server.ts']).toContain('catchAll: ["path"]');
	});

	test('_app runs under the root layout, API routes are mounted, the project files follow', () => {
		expect(result.writes['shell/_app.tsx']).toContain("import '../styles.css';");
		expect(result.writes['routes/layout.tsx']).toContain("import App from '../shell/_app';");
		expect(result.writes['routes/layout.tsx']).toContain('nextRootLayout({ App })');
		expect(result.writes['server/api/posts/[id].ts']).toBeDefined();
		expect(result.writes['src/backend/server.ts']).toContain(`.all("/api/posts/:id", nextApiRoute(api0, { pattern: "/api/posts/[id]" }))`);
		const pkg = JSON.parse(result.writes['package.json'] ?? '{}');
		expect(pkg.dependencies.next).toBeUndefined();
		expect(pkg.dependencies.react).toBe('^19.2.0');
		expect(pkg.scripts).toEqual({ build: 'absolute build', dev: 'absolute dev', start: 'absolute start' });
		expect(JSON.parse(result.writes['tsconfig.json'] ?? '{}')).toEqual({ compilerOptions: { jsx: 'react-jsx' }, include: ['**/*.tsx'] });
		expect(result.writes['absolute.config.ts']).toContain("publicDirectory: 'public'");
		expect(result.deletes).toContain('next.config.js');
		expect(result.deletes).toContain('pages/index.js');
	});
});

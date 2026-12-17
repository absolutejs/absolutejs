import { describe, expect, test } from 'bun:test';
import { rebaseImports } from '../../../src/migrate/next/imports';
import { rewriteNextSource } from '../../../src/migrate/next/jsx';
import { planPagesRouterConversion } from '../../../src/migrate/next/pagesRouter';

const plan = (files: Record<string, string>) =>
	planPagesRouterConversion({
		elysiaVersion: '2.0.0',
		files: new Map(Object.entries(files)),
		frameworkVersion: '0.20.0'
	});

describe('JSX and imports', () => {
	test('Link: the <a> child unwraps onto Link, Next-only props go, prefetch becomes a mode', () => {
		const { text } = rewriteNextSource(
			'a.jsx',
			`import NextLink from 'next/link';
export const Nav = () => (
	<NextLink href="/about" passHref prefetch={false}>
		<a className="nav" title="About">About <b>us</b></a>
	</NextLink>
);`
		);
		expect(text).toContain(
			`import { Link as NextLink } from '@absolutejs/absolute/react/components';`
		);
		expect(text).toContain(
			'<NextLink href="/about" prefetch="none" className="nav" title="About">'
		);
		expect(text).toContain('About <b>us</b>');
		expect(text).not.toContain('<a ');
		expect(text).not.toContain('passHref');
	});

	test('Link: `as` becomes the href and an object href is formatted', () => {
		const { text } = rewriteNextSource(
			'a.tsx',
			`import Link from 'next/link';
const a = <Link href="/post/[id]" as={\`/post/\${id}\`}>x</Link>;
const b = <Link href={{ pathname: '/blog/[slug]', query: { slug } }}>y</Link>;`
		);
		expect(text).toContain('<Link href={`/post/${id}`}>x</Link>');
		expect(text).toContain(
			"href={formatNextUrl({ pathname: '/blog/[slug]', query: { slug } })}"
		);
		expect(text).toContain(
			`import { formatNextUrl } from '@absolutejs/absolute/next/router';`
		);
	});

	test('next/head becomes a fragment; the rest of next/* moves to the framework; unsupported is reported', () => {
		const { findings, text } = rewriteNextSource(
			'a.tsx',
			`import Head from 'next/head';
import { useRouter } from 'next/router';
import type { GetStaticProps } from 'next';
import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
export const A = () => <><Head><title>Hi</title></Head><p /></>;`
		);
		expect(text).not.toContain("from 'next/head'");
		expect(text).toContain('<><><title>Hi</title></><p /></>');
		expect(text).toContain(`from '@absolutejs/absolute/next/router'`);
		expect(text).toContain(
			`import type { GetStaticProps } from '@absolutejs/absolute/next'`
		);
		expect(text).toContain(
			`import { cookies } from '@absolutejs/absolute/next/headers'`
		);
		expect(text).toContain(
			`import { revalidatePath } from '@absolutejs/absolute/next/cache'`
		);
		expect(findings.map((finding) => finding.message).join()).toContain(
			'next/cache'
		);
	});
});

describe('next.config', () => {
	test('redirects, rewrites, headers, basePath and images carry over; the rest is reported', async () => {
		const { convertNextConfig } =
			await import('../../../src/migrate/next/config');
		const result = convertNextConfig(
			'next.config.js',
			`/** @type {import('next').NextConfig} */
const nextConfig = {
	reactStrictMode: true,
	basePath: '/docs',
	images: { domains: ['cdn.example.com'], formats: ['image/avif', 'image/webp'] },
	async redirects() {
		return [
			{ source: '/old/:path*', destination: '/new/:path*', permanent: true },
			{ source: '/temp', destination: '/', permanent: false },
			{ source: '/x', has: [{ type: 'query', key: 'a' }], destination: '/y', permanent: false }
		];
	},
	rewrites: async () => [{ source: '/p/:id', destination: '/products/:id' }],
	headers: async () => [{ source: '/(.*)', headers: [{ key: 'Cache-Control', value: 'public, max-age=60' }] }],
	webpack: (config) => config,
};
module.exports = nextConfig;`
		);
		expect(result.entries).toContain('basePath: "/docs"');
		expect(result.entries).toContain(
			'images: {"remotePatterns":[{hostname: "cdn.example.com"}],"formats":["avif","webp"]}'.replace(
				/"(remotePatterns|formats)":/g,
				'$1: '
			)
		);
		expect(
			result.entries.find((entry) => entry.startsWith('redirects'))
		).toContain('{ from: "/old/*", to: "/new/*" }');
		expect(
			result.entries.find((entry) => entry.startsWith('redirects'))
		).toContain('{ from: "/temp", to: "/", status: 307 }');
		expect(
			result.entries.find((entry) => entry.startsWith('rewrites'))
		).toContain('{ from: "/p/:id", to: "/products/:id" }');
		expect(
			result.entries.find((entry) => entry.startsWith('headers'))
		).toContain(
			'{ path: "/*", headers: {"Cache-Control":"public, max-age=60"} }'
		);
		expect(result.complete).toBe(false);
		expect(
			result.findings.map((finding) => finding.message).join('\n')
		).toMatch(/has.*missing[\s\S]*webpack/);
	});
});

describe('fonts and styled-jsx', () => {
	test('next/font/google becomes googleFontFamily, localFont files go to public/', () => {
		const { fontFiles, text } = rewriteNextSource(
			'app/layout.tsx',
			`import { Inter, Roboto_Mono as Mono } from 'next/font/google';
import localFont from 'next/font/local';
const inter = Inter({ subsets: ['latin'] });
const geist = localFont({ src: './fonts/GeistVF.woff', variable: '--font-geist' });`
		);
		expect(text).toContain(
			`import { googleFontFamily } from '@absolutejs/absolute/next/font';\nconst Inter = googleFontFamily("Inter");\nconst Mono = googleFontFamily("Roboto Mono");`
		);
		expect(text).toContain(
			`import { localFont } from '@absolutejs/absolute/next/font';`
		);
		expect(text).toContain(
			`localFont({ src: "/next-fonts/GeistVF.woff", variable: '--font-geist' })`
		);
		expect(fontFiles).toEqual({
			'app/fonts/GeistVF.woff': '/next-fonts/GeistVF.woff'
		});
	});

	test('<style jsx> becomes <style>, and losing the scope is reported', () => {
		const { findings, text } = rewriteNextSource(
			'a.jsx',
			'export const A = () => <div><style jsx>{`p { color: red }`}</style><style jsx global>{`body { margin: 0 }`}</style></div>;'
		);
		expect(text).toBe(
			'export const A = () => <div><style>{`p { color: red }`}</style><style>{`body { margin: 0 }`}</style></div>;'
		);
		expect(findings).toHaveLength(1);
	});
});

describe('relative imports across moves', () => {
	test('a moved file and a file importing it both point at the new place', () => {
		const result = rebaseImports(
			[
				{
					newPath: 'server/x/y.ts',
					oldPath: 'pages/api/y.ts',
					text: "import db from '../../lib/db';"
				},
				{
					newPath: 'lib/use.ts',
					oldPath: 'lib/use.ts',
					text: "import { a } from '../pages/api/y';\nimport c from './c';"
				}
			],
			new Set(['pages/api/y.ts', 'lib/db.ts', 'lib/use.ts', 'lib/c.ts']),
			new Map([['pages/api/y.ts', 'server/x/y.ts']])
		);
		expect(result.get('server/x/y.ts')).toBeUndefined();
		expect(result.get('lib/use.ts')).toBe(
			"import { a } from '../server/x/y';\nimport c from './c';"
		);
	});
});

describe('the Pages Router conversion', () => {
	const project: Record<string, string> = {
		'next.config.js': 'module.exports = { reactStrictMode: true };',
		'package.json': JSON.stringify(
			{
				dependencies: {
					next: 'latest',
					react: '^18',
					'react-dom': '^18'
				},
				scripts: {
					build: 'next build',
					dev: 'next dev',
					start: 'next start'
				}
			},
			null,
			2
		),
		'pages/_app.tsx':
			"import '../styles.css';\nexport default function App({ Component, pageProps }) { return <Component {...pageProps} />; }",
		'pages/api/posts/[id].ts':
			'export default function handler(req, res) { res.json({ id: req.query.id }); }',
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
		'pages/index.js':
			'import Link from \'next/link\';\nconst Home = () => <Link href="/blog/a"><a>A</a></Link>;\nexport default Home;',
		'pages/plasmic.tsx':
			"import { prefetch } from '../lib/p';\nexport default function P() { return <p />; }\nexport async function getStaticProps() { return { props: { cache: await prefetch(<b>x</b>) } }; }",
		'postcss.config.js':
			'module.exports = { plugins: { tailwindcss: {} } };',
		'public/logo.png': '',
		'styles.css': 'body{}',
		'tailwind.config.js':
			"module.exports = { content: ['./pages/**/*.{js,tsx}', './components/**/*.tsx'] };",
		'tsconfig.json':
			'{\n  "compilerOptions": { "jsx": "preserve", "plugins": [{ "name": "next" }] },\n  "include": ["next-env.d.ts", "**/*.tsx"]\n}'
	};
	const result = plan(project);

	test('pages move to routes with their data functions in .server.ts', () => {
		const page = result.writes['routes/blog/[slug].tsx'] ?? '';
		const server = result.writes['routes/blog/[slug].server.ts'] ?? '';
		expect(page).not.toContain('getStaticPaths()');
		expect(page).not.toContain('toPost');
		expect(page).not.toContain('lib/posts');
		expect(page).toContain("import { Card } from '../../components/Card';");
		expect(page).toContain(
			"import type { getStaticProps } from './[slug].server';"
		);
		expect(page).toContain(
			'export default withNextPage(Post, "/blog/[slug]", NextApp);'
		);
		expect(page).toContain("import NextApp from '../../shell/_app';");
		expect(server).toContain("import { posts } from '../../lib/posts';");
		expect(server).toContain('const toPost =');
		expect(server).toContain(
			'export const load = fromGetStaticProps(getStaticProps, ROUTE);'
		);
		expect(server).toContain(
			'export const entries = fromGetStaticPaths(getStaticPaths, ROUTE);'
		);
		expect(
			result.findings.some((finding) =>
				finding.message.includes('revalidate')
			)
		).toBe(true);
	});

	test('a .js page becomes .jsx; an anonymous default export is wrapped; an optional catch-all also serves its own path', () => {
		expect(result.writes['routes/index.jsx']).toContain(
			'<Link href="/blog/a">A</Link>'
		);
		expect(result.writes['routes/index.jsx']).toContain(
			'export default withNextPage(Home, "/", NextApp);'
		);
		expect(result.writes['routes/docs/[...path].jsx']).toContain(
			'export default withNextPage(() => <p>docs</p>, "/docs/[[...path]]", NextApp);'
		);
		expect(result.writes['routes/docs/index.jsx']).toBe(
			"export { default } from './[...path]';\n"
		);
		expect(result.writes['routes/docs/[...path].server.js']).toContain(
			'catchAll: ["path"]'
		);
	});

	test('_app runs under the root layout, API routes are mounted, the project files follow', () => {
		expect(result.writes['shell/_app.tsx']).toContain(
			"import '../styles.css';"
		);
		expect(result.writes['routes/layout.tsx']).toContain(
			'export default nextRootLayout();'
		);
		expect(result.writes['server/api/posts/[id].ts']).toBeDefined();
		expect(result.writes['src/backend/server.ts']).toContain(
			`.all("/api/posts/:id", nextApiRoute(api0, { pattern: "/api/posts/[id]" }))`
		);
		const pkg = JSON.parse(result.writes['package.json'] ?? '{}');
		expect(pkg.dependencies.next).toBeUndefined();
		expect(pkg.dependencies.react).toBe('^19.2.0');
		expect(pkg.scripts).toEqual({
			build: 'absolute build',
			dev: 'absolute dev',
			start: 'absolute start'
		});
		expect(JSON.parse(result.writes['tsconfig.json'] ?? '{}')).toEqual({
			compilerOptions: { jsx: 'react-jsx' },
			include: ['**/*.tsx']
		});
		expect(result.writes['absolute.config.ts']).toContain(
			"publicDirectory: 'public'"
		);
		expect(result.deletes).toContain('next.config.js');
		expect(result.writes['routes/plasmic.server.tsx']).toContain(
			'await prefetch(<b>x</b>)'
		);
		expect(result.writes['absolute.config.ts']).toContain(
			"postcss: { config: './postcss.config.js' }"
		);
		expect(result.writes['tailwind.config.js']).toContain(
			"'./{routes,shell}/**/*.{js,tsx}', './components/**/*.tsx'"
		);
		expect(result.deletes).toContain('pages/index.js');
	});
});

describe('a page re-exporting data functions it imports or declares', () => {
	const result = plan({
		'package.json': '{ "dependencies": { "next": "16.0.0" } }',
		'pages/[...slug].tsx':
			"export default function Page() { return <p />; }\nexport async function getStaticProps() { return { props: {} }; }\nexport async function getStaticPaths() { return { fallback: 'blocking', paths: [] }; }",
		'pages/index.ts':
			'import Page, { getStaticProps } from "./[...slug]";\n\nexport default Page;\n\nexport { getStaticProps };',
		'pages/local.tsx':
			'async function getStaticProps() { return { props: {} }; }\nexport default function Local() { return <p />; }\nexport { getStaticProps };'
	});

	test("an imported one comes from the other page's server module", () => {
		const server = result.writes['routes/index.server.ts'] ?? '';
		expect(server).not.toContain('undefined');
		expect(server).toContain(
			'import { getStaticProps } from "./[...slug].server";'
		);
		expect(server).toContain('fromGetStaticProps(getStaticProps');
		expect(result.writes['routes/index.ts'] ?? '').not.toContain(
			'getStaticProps'
		);
	});

	test('a declared one moves to the server module and is exported there', () => {
		const server = result.writes['routes/local.server.ts'] ?? '';
		expect(server).toContain('async function getStaticProps()');
		expect(server).toContain('export { getStaticProps };');
		expect(result.writes['routes/local.tsx'] ?? '').not.toContain(
			'getStaticProps'
		);
	});
});

describe('Babel config', () => {
	test("only Next's preset: removed; anything else: left by hand, named", () => {
		const plain = plan({
			'.babelrc': '{ "presets": ["next/babel"] }',
			'package.json': '{ "dependencies": { "next": "16.0.0" } }',
			'pages/index.js': 'export default () => <p />;'
		});
		expect(plain.deletes).toContain('.babelrc');
		expect(
			plain.findings.filter((finding) => finding.file === '.babelrc')
		).toHaveLength(0);

		const custom = plan({
			'.babelrc':
				'{\n  "presets": ["next/babel"],\n  "plugins": ["@babel/plugin-proposal-do-expressions"]\n}',
			'package.json': '{ "dependencies": { "next": "16.0.0" } }',
			'pages/index.js': 'export default () => <p />;'
		});
		const finding = custom.findings.find(
			(entry) => entry.file === '.babelrc'
		);
		expect(finding?.severity).toBe('manual');
		expect(finding?.message).toContain(
			'`@babel/plugin-proposal-do-expressions`'
		);
		expect(custom.deletes).not.toContain('.babelrc');
	});
});

describe('i18n', () => {
	test("the route carries next.config's locales to its data functions", () => {
		const result = plan({
			'next.config.js':
				"module.exports = { i18n: { defaultLocale: 'en', locales: ['en', 'de'] } };",
			'package.json': '{ "dependencies": { "next": "16.0.0" } }',
			'pages/index.js':
				'export default () => <p />;\nexport async function getStaticProps({ locale }) { return { props: { locale } }; }'
		});
		expect(result.writes['routes/index.server.js'] ?? '').toContain(
			'i18n: {"defaultLocale":"en","locales":["en","de"]}'
		);
	});

	test('a page with no data function is given them by withNextPage', () => {
		const result = plan({
			'next.config.js':
				"module.exports = { i18n: { defaultLocale: 'en', locales: ['en', 'de'] } };",
			'package.json': '{ "dependencies": { "next": "16.0.0" } }',
			'pages/about.js':
				'export default function About() { return <p />; }'
		});
		expect(result.writes['routes/about.jsx']).toContain(
			'withNextPage(About, "/about", undefined, {"defaultLocale":"en","locales":["en","de"]})'
		);
	});
});

describe('styled-jsx/css', () => {
	test("the import moves to the framework's counterpart", () => {
		const { text } = rewriteNextSource(
			'styles/global.js',
			"import css from 'styled-jsx/css';\nexport default css.global`body { margin: 0 }`;"
		);
		expect(text).toContain(
			"import css from '@absolutejs/absolute/next/styled-jsx-css';"
		);
	});

	test("styled-jsx's registry moves to the framework's counterpart", () => {
		const { text } = rewriteNextSource(
			'app/registry.tsx',
			"'use client';\nimport { StyleRegistry, createStyleRegistry } from 'styled-jsx';\nexport default function R({ children }) { const [registry] = [createStyleRegistry()]; return <StyleRegistry registry={registry}>{children}</StyleRegistry>; }"
		);
		expect(text).toContain("from '@absolutejs/absolute/next/styled-jsx';");
	});

	test('a helper module that imports only styled-jsx/css is rewritten', () => {
		const result = plan({
			'pages/index.jsx':
				"import global from '../styles/global';\nexport default function Home() { return <p>Hi</p>; }",
			'styles/global.js':
				"import css from 'styled-jsx/css';\nexport default css.global`body { margin: 0 }`;"
		});
		expect(result.writes['styles/global.js']).toContain(
			"import css from '@absolutejs/absolute/next/styled-jsx-css';"
		);
	});
});

describe('_document', () => {
	const page = 'export default function Home() { return <p>home</p>; }\n';
	const withDocument = (body: string) =>
		plan({
			'package.json': '{ "dependencies": { "next": "16.0.0" } }',
			'pages/_document.tsx': `import { Head, Html, Main, NextScript } from 'next/document';

export default function MyDocument() {
	return (
		<Html lang="en">
			<Head />
			${body}
		</Html>
	);
}
`,
			'pages/index.tsx': page
		}).writes['routes/layout.tsx'];

	test('renders on the server only when <Main /> opens <body>, as in Next', () => {
		const layout = withDocument(
			'<body className="dark">\n\t\t\t\t<Main />\n\t\t\t\t<NextScript />\n\t\t\t</body>'
		);
		expect(layout).toContain(
			"export default nextRootLayout({ document: () => import('../shell/_document') });"
		);
		expect(layout).not.toContain('import Document');
	});

	test('stays in the browser when something comes before <Main />', () => {
		const layout = withDocument(
			'<body>\n\t\t\t\t<div className="frame"><Main /></div>\n\t\t\t\t<NextScript />\n\t\t\t</body>'
		);
		expect(layout).toContain("import Document from '../shell/_document';");
		expect(layout).toContain(
			'export default nextRootLayout({ Document });'
		);
	});
});

describe('@svgr', () => {
	const files: Record<string, string> = {
		'components/Header.tsx':
			"import Logo from '../public/logo.svg';\nimport { ReactComponent as Mark } from './mark.svg';\nimport photo from './photo.png';\n\nexport const Header = () => <header><Logo /><Mark /><img src={photo.src} /></header>;\n",
		'package.json': '{ "dependencies": { "next": "16.0.0" } }',
		'pages/index.tsx':
			"import { Header } from '../components/Header';\n\nexport default function Home() { return <Header />; }\n"
	};

	test('with @svgr in next.config, an .svg import becomes ?component', () => {
		const result = plan({
			...files,
			'next.config.js':
				"module.exports = {\n\twebpack(config) {\n\t\tconfig.module.rules.push({ test: /\\.svg$/, use: ['@svgr/webpack'] });\n\t\treturn config;\n\t}\n};\n"
		});
		const header = result.writes['components/Header.tsx'] ?? '';
		expect(header).toContain(
			"import Logo from '../public/logo.svg?component';"
		);
		expect(header).toContain("import Mark from './mark.svg?component';");
		expect(header).toContain("import photo from './photo.png';");
		expect(
			result.findings.some(
				(finding) =>
					finding.file === 'components/Header.tsx' &&
					finding.message.includes('?component')
			)
		).toBe(true);
	});

	test('without it, an .svg import stays the URL', () => {
		const result = plan(files);
		expect(result.writes['components/Header.tsx'] ?? '').not.toContain(
			'?component'
		);
	});
});

describe('MDX pages', () => {
	const files: Record<string, string> = {
		'components/button.js':
			'export default function Button({ children }) { return <button>{children}</button>; }\n',
		'package.json':
			'{ "dependencies": { "next": "16.0.0", "@next/mdx": "16.0.0" } }',
		'pages/about.md': '# About\n',
		'pages/index.mdx':
			'import Button from "../components/button.js";\n\n# MDX + Next.js\n\n<Button>Hello</Button>\n'
	};

	test('under @next/mdx, an MDX page is an MDX route, and @mdx-js/mdx is added', () => {
		const result = plan({
			...files,
			'next.config.js':
				'const withMDX = require("@next/mdx")();\nmodule.exports = withMDX({ pageExtensions: ["js", "jsx", "mdx"] });\n'
		});
		expect(result.copies['pages/index.mdx']).toBe('routes/index.mdx');
		expect(result.copies['pages/about.md']).toBe('routes/about.mdx');
		expect(result.writes['package.json'] ?? '').toContain('"@mdx-js/mdx"');
		// `pageExtensions` only enabled MDX, which a route already reads.
		expect(
			result.findings.some(
				(finding) =>
					finding.message.includes('MDX page') ||
					finding.message.includes('pageExtensions')
			)
		).toBe(false);
	});

	test('without @next/mdx (Nextra), an MDX page is reported and stays', () => {
		const result = plan(files);
		expect(result.copies['pages/index.mdx']).toBeUndefined();
		expect(
			result.findings.some(
				(finding) =>
					finding.file === 'pages/index.mdx' &&
					finding.severity === 'manual'
			)
		).toBe(true);
	});
});

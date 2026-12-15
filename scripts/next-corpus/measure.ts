/* Counts the Next.js features each example app uses, for docs/NEXTJS_MIGRATION_PLAN.md.
 * bun scripts/next-corpus/measure.ts <tag> <dir>, where <dir>/<tag>/examples is
 * `git archive <tag> examples` of vercel/next.js. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, basename } from 'node:path';

const walk = (dir: string, out: string[] = []) => {
	for (const name of readdirSync(dir)) {
		if (
			name === 'node_modules' ||
			name === '.next' ||
			name.startsWith('.git')
		)
			continue;
		const path = join(dir, name);
		const stats = statSync(path);
		if (stats.isDirectory()) walk(path, out);
		else out.push(path);
	}

	return out;
};
const [, , version, corpusDir] = process.argv;
if (!version || !corpusDir) throw new Error('usage: measure.ts <tag> <dir>');
const root = join(corpusDir, version, 'examples');
const features: Record<string, number> = {};
const nextImports: Record<string, number> = {};
const configKeys: Record<string, number> = {};
let total = 0;
const hit = (set: Set<string>, key: string) => set.add(key);
for (const example of readdirSync(root)) {
	const dir = join(root, example);
	if (!statSync(dir).isDirectory()) continue;
	const files = walk(dir);
	if (!files.some((f) => basename(f) === 'package.json')) continue;
	total++;
	const seen = new Set<string>();
	const imports = new Set<string>();
	for (const file of files) {
		const rel = relative(dir, file).replace(/\\/g, '/');
		const src = /\.(m?[jt]sx?)$/.test(file)
			? readFileSync(file, 'utf8')
			: '';
		const inApp =
			/(^|\/)(src\/)?app\//.test(rel) && !rel.includes('/pages/');
		const inPages = /^(src\/)?pages\//.test(rel);
		if (inApp && /\/page\.[jt]sx?$/.test(rel)) hit(seen, 'router:app');
		if (
			inPages &&
			/\.(m?[jt]sx?)$/.test(rel) &&
			!/^(src\/)?pages\/api\//.test(rel)
		)
			hit(seen, 'router:pages');
		if (/^(src\/)?pages\/api\//.test(rel)) hit(seen, 'pages/api');
		if (/^(src\/)?pages\/_app\./.test(rel)) hit(seen, 'pages/_app');
		if (/^(src\/)?pages\/_document\./.test(rel))
			hit(seen, 'pages/_document');
		if (/^(src\/)?(middleware)\.[jt]s$/.test(rel))
			hit(seen, 'middleware.ts');
		if (/^(src\/)?(proxy)\.[jt]s$/.test(rel)) hit(seen, 'proxy.ts');
		if (/^next\.config\./.test(rel)) {
			const cfg = readFileSync(file, 'utf8');
			for (const key of [
				'images',
				'redirects',
				'rewrites',
				'headers',
				'basePath',
				'i18n',
				'output',
				'env',
				'experimental',
				'webpack',
				'trailingSlash',
				'transpilePackages',
				'serverExternalPackages',
				'reactStrictMode',
				'assetPrefix',
				'typedRoutes',
				'cacheComponents'
			])
				if (new RegExp(`\\b${key}\\s*[:(]`).test(cfg))
					configKeys[key] = (configKeys[key] ?? 0) + 1;
		}
		if (inApp) {
			if (/\/route\.[jt]sx?$/.test(rel)) hit(seen, 'app:route.ts');
			if (/\/layout\.[jt]sx?$/.test(rel)) hit(seen, 'app:layout');
			if (/\/(loading)\.[jt]sx?$/.test(rel)) hit(seen, 'app:loading');
			if (/\/(error|global-error)\.[jt]sx?$/.test(rel))
				hit(seen, 'app:error');
			if (/\/not-found\.[jt]sx?$/.test(rel)) hit(seen, 'app:not-found');
			if (/\/template\.[jt]sx?$/.test(rel)) hit(seen, 'app:template');
			if (/\/default\.[jt]sx?$/.test(rel)) hit(seen, 'app:default');
			if (/\/@[^/]+\//.test(rel)) hit(seen, 'app:parallel @slot');
			if (/\/\(\.{1,3}\)|\/\(\.\)/.test(rel))
				hit(seen, 'app:intercepting (.)');
			if (/\/\([^./][^/]*\)\//.test(rel)) hit(seen, 'app:(group)');
			if (/\[\.\.\.[^\]]+\]/.test(rel)) hit(seen, 'app:[...catchall]');
			if (/\[\[\.\.\./.test(rel)) hit(seen, 'app:[[...optional]]');
			if (
				/(opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.[jt]sx?$/.test(
					rel
				)
			)
				hit(seen, 'app:metadata files');
			if (
				/\/(page|layout)\.[jt]sx?$/.test(rel) &&
				/export\s+default\s+async\s+function|export\s+default\s+async\s*\(/.test(
					src
				)
			)
				hit(seen, 'app:async server component');
			if (
				/export\s+(const|async function|function)\s+generateStaticParams/.test(
					src
				)
			)
				hit(seen, 'app:generateStaticParams');
			if (/export\s+const\s+metadata\b/.test(src))
				hit(seen, 'app:metadata export');
			if (/export\s+(async\s+)?function\s+generateMetadata/.test(src))
				hit(seen, 'app:generateMetadata');
			if (
				/export\s+const\s+(revalidate|dynamic|runtime|fetchCache|dynamicParams)\b/.test(
					src
				)
			)
				hit(seen, 'app:route segment config');
			if (/await\s+(props\.)?params\b|params:\s*Promise</.test(src))
				hit(seen, 'app:params as Promise (15+)');
		}
		if (src) {
			if (/^\s*['"]use client['"]/m.test(src)) hit(seen, "'use client'");
			if (/^\s*['"]use server['"]/m.test(src)) hit(seen, "'use server'");
			if (/^\s*['"]use cache['"]/m.test(src)) hit(seen, "'use cache'");
			if (
				/export\s+(async\s+)?(function|const)\s+getServerSideProps/.test(
					src
				)
			)
				hit(seen, 'pages:getServerSideProps');
			if (
				/export\s+(async\s+)?(function|const)\s+getStaticProps/.test(
					src
				)
			)
				hit(seen, 'pages:getStaticProps');
			if (
				/export\s+(async\s+)?(function|const)\s+getStaticPaths/.test(
					src
				)
			)
				hit(seen, 'pages:getStaticPaths');
			if (
				/\.getInitialProps\s*=|static\s+(async\s+)?getInitialProps/.test(
					src
				)
			)
				hit(seen, 'pages:getInitialProps');
			if (/<style\s+jsx/.test(src)) hit(seen, 'styled-jsx');
			if (/legacyBehavior|<Link[^>]*>\s*<a[\s>]/.test(src))
				hit(seen, 'Link with <a> child (pre-13)');
			for (const [, specifier] of src.matchAll(
				/from\s+['"](next\/[a-z/-]+|next)['"]/g
			))
				if (specifier) imports.add(specifier);
			for (const [, specifier] of src.matchAll(
				/require\(['"](next\/[a-z/-]+)['"]\)/g
			))
				if (specifier) imports.add(specifier);
			if (/\.module\.(s?css)['"]/.test(src)) hit(seen, 'css modules');
			if (/from\s+['"]styled-components['"]|@emotion\//.test(src))
				hit(seen, 'css-in-js lib');
		}
		if (
			/tailwind\.config\.|postcss\.config/.test(rel) &&
			/tailwind/.test(readFileSync(file, 'utf8'))
		)
			hit(seen, 'tailwind');
		if (
			basename(file) === 'package.json' &&
			/"tailwindcss"/.test(readFileSync(file, 'utf8'))
		)
			hit(seen, 'tailwind');
		if (/\.scss$/.test(rel)) hit(seen, 'sass');
	}
	for (const key of seen) features[key] = (features[key] ?? 0) + 1;
	for (const key of imports) nextImports[key] = (nextImports[key] ?? 0) + 1;
}
const pct = (count: number) => `${Math.round((100 * count) / total)}%`;
const show = (title: string, rec: Record<string, number>) => {
	console.log(
		`  ${title}: ${Object.entries(rec)
			.sort((left, right) => right[1] - left[1])
			.map(([key, count]) => `${key} ${pct(count)}`)
			.join(', ')}`
	);
};
console.log(`${version}: ${total} examples`);
show('features', features);
show('next imports', nextImports);
show('next.config keys', configKeys);

/* Convert one Next.js example into a copy and print the plan's findings.
 *
 *   bun scripts/next-corpus/convert.ts <example dir> <output dir>
 *
 * The output dir is replaced. The corpus run (run.ts) builds and serves it. */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { planPagesRouterConversion } from '../../src/migrate/next/pagesRouter';

const TEXT_RE = /\.(?:[cm]?[jt]sx?|json|css|scss|sass|less|md|mdx|html|svg|txt|ya?ml|graphql|gql)$|(^|\/)\.[a-z]+rc$/i;

const listFiles = (root: string, dir = root): string[] =>
	readdirSync(dir).flatMap((name) => {
		if (name === 'node_modules' || name === '.git' || name === '.next') return [];
		const path = join(dir, name);

		return statSync(path).isDirectory() ? listFiles(root, path) : [relative(root, path)];
	});

export const convertExample = (from: string, to: string) => {
	const files = new Map<string, string>();
	for (const path of listFiles(from)) files.set(path, TEXT_RE.test(path) ? readFileSync(join(from, path), 'utf8') : '');
	const frameworkVersion = JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')).version as string;
	const plan = planPagesRouterConversion({ elysiaVersion: '2.0.0-rc.1', files, frameworkVersion });
	rmSync(to, { force: true, recursive: true });
	cpSync(from, to, { filter: (path) => !/\/(node_modules|\.next)(\/|$)/.test(path), recursive: true });
	for (const [source, target] of Object.entries(plan.copies)) {
		mkdirSync(dirname(join(to, target)), { recursive: true });
		cpSync(join(from, source), join(to, target));
	}
	for (const path of plan.deletes) rmSync(join(to, path), { force: true });
	for (const [path, text] of Object.entries(plan.writes)) {
		mkdirSync(dirname(join(to, path)), { recursive: true });
		writeFileSync(join(to, path), text);
	}
	// Folders emptied by the moves.
	for (const dir of ['pages', 'src/pages']) {
		const path = join(to, dir);
		if (existsSync(path) && listFiles(path).length === 0) rmSync(path, { force: true, recursive: true });
	}

	return plan;
};

if (import.meta.main) {
	const [from, to] = process.argv.slice(2);
	if (!from || !to) throw new Error('usage: convert.ts <example dir> <output dir>');
	const plan = convertExample(from, to);
	console.log(JSON.stringify({ findings: plan.findings, summary: plan.summary }, null, 2));
}

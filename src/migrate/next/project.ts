/* Reading a Next.js project for the conversion and writing the plan back.
 * The only part of the Next conversion that touches disk. */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { NextPlan } from './pagesRouter';

const TEXT_RE = /\.(?:[cm]?[jt]sx?|json|css|scss|sass|less|md|mdx|html|svg|txt|ya?ml|graphql|gql|env)$|(^|\/)\.[a-z.]+$/i;
const SKIPPED = new Set(['.git', '.next', '.turbo', '.vercel', 'build', 'node_modules', 'out']);

const listFiles = (root: string, dir = root): string[] =>
	readdirSync(dir).flatMap((name) => {
		if (SKIPPED.has(name)) return [];
		const path = join(dir, name);
		const stat = statSync(path, { throwIfNoEntry: false });
		if (!stat) return [];

		return stat.isDirectory() ? listFiles(root, path) : [relative(root, path).split('\\').join('/')];
	});

/** Every file of the project: text files with their contents, others with ''. */
export const readNextProject = (root: string) => {
	const files = new Map<string, string>();
	for (const path of listFiles(root)) files.set(path, TEXT_RE.test(path) ? readFileSync(join(root, path), 'utf8') : '');

	return files;
};

/** Write a plan into `root` (or a copy of `from` at `root`). */
export const applyNextPlan = (root: string, plan: NextPlan, from = root) => {
	for (const [source, target] of Object.entries(plan.copies)) {
		mkdirSync(dirname(join(root, target)), { recursive: true });
		cpSync(join(from, source), join(root, target));
	}
	for (const path of plan.deletes) rmSync(join(root, path), { force: true });
	for (const [path, text] of Object.entries(plan.writes)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	// Folders the moves emptied.
	for (const dir of ['pages', 'src/pages']) {
		const path = join(root, dir);
		if (existsSync(path) && listFiles(path).length === 0) rmSync(path, { force: true, recursive: true });
	}
};

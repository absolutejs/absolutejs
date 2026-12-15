/* Relative imports across a move: each specifier is resolved where the
 * file was, against the files as they were, then written again from
 * where the file is to where its target went. */

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const SPECIFIER_RE = /(\bfrom\s*|\bimport\s*|\bimport\(\s*|\brequire\(\s*)(['"])(\.{1,2}\/[^'"]*|\.{1,2})\2/g;

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

const normalize = (path: string) => {
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') parts.pop();
		else parts.push(part);
	}

	return parts.join('/');
};

const resolve = (from: string, specifier: string, exists: (path: string) => boolean) => {
	const base = normalize(`${dirOf(from)}/${specifier}`);
	for (const extension of EXTENSIONS) if (exists(`${base}${extension}`)) return { index: false, path: `${base}${extension}` };
	for (const extension of EXTENSIONS.slice(1)) if (exists(`${base}/index${extension}`)) return { index: true, path: `${base}/index${extension}` };

	return undefined;
};

const relative = (fromFile: string, toPath: string) => {
	const from = dirOf(fromFile).split('/').filter(Boolean);
	const to = toPath.split('/').filter(Boolean);
	let common = 0;
	while (common < from.length && common < to.length && from[common] === to[common]) common += 1;
	const up = from.length - common;
	const rest = to.slice(common).join('/');
	if (up === 0) return rest ? `./${rest}` : '.';

	return `${'../'.repeat(up)}${rest}`.replace(/\/$/, '');
};

export type RebaseEntry = {
	/** Where the file is going. */
	newPath: string;
	/** Where its imports were written from. */
	oldPath: string;
	text: string;
};

/** Each entry's text with its relative imports rewritten, when any changed. */
export const rebaseImports = (entries: readonly RebaseEntry[], original: ReadonlySet<string>, moved: ReadonlyMap<string, string>) => {
	const results = new Map<string, string>();
	const exists = (path: string) => original.has(path);
	for (const { newPath, oldPath, text } of entries) {
		const rewritten = text.replace(SPECIFIER_RE, (match, lead: string, quote: string, specifier: string) => {
			const found = resolve(oldPath, specifier, exists);
			if (!found) return match;
			const target = moved.get(found.path) ?? found.path;
			let next: string;
			if (found.index && /\/index\.[^/]+$/.test(target)) next = relative(newPath, dirOf(target));
			else if (/\.[a-z]+$/i.test(specifier.slice(specifier.lastIndexOf('/') + 1)) && found.path.endsWith(specifier.slice(specifier.lastIndexOf('/') + 1))) next = relative(newPath, target);
			else next = relative(newPath, target.replace(/\.(?:[cm]?[jt]sx?)$/, ''));

			return next === specifier ? match : `${lead}${quote}${next}${quote}`;
		});
		if (rewritten !== text) results.set(newPath, rewritten);
	}

	return results;
};

/* Relative imports across a move: each specifier is resolved where the
 * file was, against the files as they were, then written again from
 * where the file is to where its target went. */

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const SPECIFIER_RE =
	/(\bfrom\s*|\bimport\s*|\bimport\(\s*|\brequire\(\s*|\bvi\.mock\(\s*|\bjest\.mock\(\s*)(['"])([^'"\n]+)\2/g;

export const dirOf = (path: string) =>
	path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

/** A tsconfig `paths` entry with one `*`: `@/*` → `./src/*` is `{ prefix: '@/', dir: 'src/' }`. */
export type PathAlias = { dir: string; prefix: string };

/** The single-star aliases in a tsconfig/jsconfig (comments and trailing commas allowed). */
export const pathAliasesOf = (configText: string | undefined) => {
	if (!configText) return [];
	const json = configText
		.replace(
			/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
			(match, string: string | undefined) => string ?? ''
		)
		.replace(/,(\s*[}\]])/g, '$1');
	let parsed: {
		compilerOptions?: {
			baseUrl?: string;
			paths?: Record<string, string[]>;
		};
	};
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	const baseUrl = normalize(parsed.compilerOptions?.baseUrl ?? '.');
	const aliases: PathAlias[] = [];
	for (const [key, [target] = []] of Object.entries(
		parsed.compilerOptions?.paths ?? {}
	)) {
		if (!key.endsWith('*') || !target?.endsWith('*')) continue;
		const dir = normalize(`${baseUrl}/${target.slice(0, -1)}`);
		aliases.push({ dir: dir ? `${dir}/` : '', prefix: key.slice(0, -1) });
	}

	// The longest prefix wins, as in TypeScript.
	return aliases.sort(
		(left, right) => right.prefix.length - left.prefix.length
	);
};

const normalize = (path: string) => {
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') parts.pop();
		else parts.push(part);
	}

	return parts.join('/');
};

export const relativeImport = (fromFile: string, toPath: string) => {
	const from = dirOf(fromFile).split('/').filter(Boolean);
	const to = toPath.split('/').filter(Boolean);
	let common = 0;
	while (
		common < from.length &&
		common < to.length &&
		from[common] === to[common]
	)
		common += 1;
	const levelsUp = from.length - common;
	const rest = to.slice(common).join('/');
	if (levelsUp === 0) return rest ? `./${rest}` : '.';

	return `${'../'.repeat(levelsUp)}${rest}`.replace(/\/$/, '');
};

/** Where `specifier`, written in `from`, points among the files `exists`
 *  knows: the file, and whether it was a folder's index. */
export const resolveImport = (
	from: string,
	specifier: string,
	exists: (path: string) => boolean,
	alias?: PathAlias
) => {
	const base = alias
		? normalize(`${alias.dir}${specifier.slice(alias.prefix.length)}`)
		: normalize(`${dirOf(from)}/${specifier}`);
	for (const extension of EXTENSIONS)
		if (exists(`${base}${extension}`))
			return { index: false, path: `${base}${extension}` };
	for (const extension of EXTENSIONS.slice(1))
		if (exists(`${base}/index${extension}`))
			return { index: true, path: `${base}/index${extension}` };

	return undefined;
};

export type RebaseEntry = {
	/** Where the file is going. */
	newPath: string;
	/** Where its imports were written from. */
	oldPath: string;
	text: string;
};

/** Each entry's text with its relative imports rewritten, when any changed. */
export const rebaseImports = (
	entries: readonly RebaseEntry[],
	original: ReadonlySet<string>,
	moved: ReadonlyMap<string, string>,
	aliases: readonly PathAlias[] = []
) => {
	const results = new Map<string, string>();
	const exists = (path: string) => original.has(path);
	for (const { newPath, oldPath, text } of entries) {
		const rewritten = text.replace(
			SPECIFIER_RE,
			(match, lead: string, quote: string, specifier: string) => {
				const isRelative =
					specifier === '.' ||
					specifier === '..' ||
					specifier.startsWith('./') ||
					specifier.startsWith('../');
				const alias = isRelative
					? undefined
					: aliases.find((candidate) =>
							specifier.startsWith(candidate.prefix)
						);
				if (!isRelative && !alias) return match;
				const found = resolveImport(oldPath, specifier, exists, alias);
				if (!found) return match;
				const target = moved.get(found.path) ?? found.path;
				// An alias stays an alias while its target is still under the alias's folder.
				const write = (path: string) =>
					alias && path.startsWith(alias.dir)
						? `${alias.prefix}${path.slice(alias.dir.length)}`
						: relativeImport(newPath, path);
				if (alias && target === found.path) return match;
				let next: string;
				if (found.index && /\/index\.[^/]+$/.test(target))
					next = write(dirOf(target));
				else if (
					/\.[a-z]+$/i.test(
						specifier.slice(specifier.lastIndexOf('/') + 1)
					) &&
					found.path.endsWith(
						specifier.slice(specifier.lastIndexOf('/') + 1)
					)
				)
					next = write(target);
				else next = write(target.replace(/\.(?:[cm]?[jt]sx?)$/, ''));

				return next === specifier
					? match
					: `${lead}${quote}${next}${quote}`;
			}
		);
		if (rewritten !== text) results.set(newPath, rewritten);
	}

	return results;
};

const SVG_DEFAULT_IMPORT =
	/(import\s+[A-Za-z_$][\w$]*\s+from\s*)(['"])([^'"]+\.svg)\2/g;
const SVG_REACT_COMPONENT_IMPORT =
	/import\s*\{\s*ReactComponent\s+as\s+([A-Za-z_$][\w$]*)\s*\}\s*from\s*(['"])([^'"]+\.svg)\2/g;

/** With `@svgr`, a `.svg` import is a React component: here that is
 *  `./logo.svg?component`. `import { ReactComponent as Logo }` (svgr's
 *  named form) becomes the default import. */
export const svgrImportsAsComponents = (text: string) =>
	text
		.replace(
			SVG_REACT_COMPONENT_IMPORT,
			(_match, name: string, quote: string, specifier: string) =>
				`import ${name} from ${quote}${specifier}?component${quote}`
		)
		.replace(
			SVG_DEFAULT_IMPORT,
			(_match, lead: string, quote: string, specifier: string) =>
				`${lead}${quote}${specifier}?component${quote}`
		);
/** `next.config` serves MDX pages through `@next/mdx`. */
export const usesNextMdx = (configText: string | undefined) =>
	configText !== undefined && /@next\/mdx/.test(configText);

/** `next.config` hands `.svg` imports to `@svgr`. */
export const usesSvgr = (configText: string | undefined) =>
	configText !== undefined && /@svgr\/webpack|\bsvgr\b/.test(configText);

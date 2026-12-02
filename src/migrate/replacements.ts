/* Tooling replacements: a project's tool or rule for which AbsoluteJS has a
 * better 1:1 replacement, and the exact edit that swaps it in.
 *
 * Three rules govern this file.
 *
 *   Only proven entries. An entry is here because the replacement was
 *   measured against the original on real projects and does the same job:
 *   the same options, the same scope, the same kind of finding. Where it
 *   finds more than the original (absolute/no-cycle sees cycles the default
 *   resolver hid), the entry says so, because that is a different result
 *   for the project, even if a better one.
 *
 *   Edits, never rewrites. Each finding carries the exact text edits that
 *   make the swap: the same renames a person would make by hand, in the
 *   project's own formatting. Where the project's setup is one the edit
 *   can't make faithfully (a CommonJS option the replacement doesn't take,
 *   a vue-tsc build mode), the finding says what blocks it and edits
 *   nothing.
 *
 *   Pure. Files come in through a reader, so the same catalog serves
 *   `absolute doctor` and `absolute migrate` on disk, the Studio assistant
 *   over a workspace, and the platform's portal over a repository. Nothing
 *   here writes, installs or runs anything; `verify` names what a caller
 *   should run before and after, to show the result didn't change. */

/** Files the catalog reads, from wherever the project is. */
export type ProjectReader = {
	readText: (path: string) => Promise<string | null>;
};

/** One file's text before and after the swap. */
export type ReplacementEdit = {
	after: string;
	before: string;
	path: string;
};

/** How to show a swap changed nothing it shouldn't: run `before`, apply,
 *  install, run `after`, and compare. */
export type ReplacementVerification = {
	after: string[];
	before: string[];
	/** eslint-json: compare findings per rule, with `renamedRules` mapped;
	 *  diagnostics: compare the error lines a type checker prints. */
	compare: 'diagnostics' | 'eslint-json';
	renamedRules?: Record<string, string>;
};

export type ReplacementFinding = {
	/** Why the edit can't be made as written; nothing is edited then. */
	blocked: string | null;
	edits: ReplacementEdit[];
	/** What holds between the two, stated for the person deciding. */
	equivalence: string;
	/** What was measured, on which projects. */
	evidence: string;
	id: string;
	/** The package manager has to run after the edits (a dependency moved). */
	install: boolean;
	/** Where it was found, project-relative. */
	location: string;
	replacement: string;
	replaces: string;
	title: string;
	verify: ReplacementVerification | null;
};

type Replacement = {
	find: (project: ProjectReader) => Promise<ReplacementFinding | null>;
	id: string;
};

const ESLINT_CONFIGS = [
	'eslint.config.mjs',
	'eslint.config.js',
	'eslint.config.ts',
	'eslint.config.mts',
	'eslint.config.cjs',
	'eslint.config.cts'
];

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const readJson = (text: string) => {
	try {
		const parsed: unknown = JSON.parse(text);

		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
};

/* A package.json written back in its own indentation and line ending, so a
 * one-line change stays a one-line change in review. */
const writeJsonLike = (original: string, value: unknown) => {
	const indent = /^(\s+)"/m.exec(original)?.[1] ?? '\t';
	const text = JSON.stringify(value, null, indent);

	return original.endsWith('\n') ? `${text}\n` : text;
};

const parseVersion = (version: string) => {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);

	return match ? match.slice(1).map(Number) : null;
};

const versionBelow = (version: string, floor: string) => {
	const left = parseVersion(version);
	const right = parseVersion(floor);
	if (!left || !right) return false;
	for (const [index, part] of left.entries()) {
		const other = right[index] ?? 0;
		if (part !== other) return part < other;
	}

	return false;
};

const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies'
] as const;

/** Where a package is declared and with what spec. */
const dependencySpec = (manifest: Record<string, unknown>, name: string) => {
	for (const field of DEPENDENCY_FIELDS) {
		const section = manifest[field];
		const spec = isRecord(section) ? section[name] : undefined;
		if (typeof spec === 'string') return { field, spec };
	}

	return null;
};

/* `0.14.1` → `0.16.1`, `^0.14.1` → `^0.16.1`; a spec this can't raise
 * faithfully (a tag, a range, a workspace link) is left to the project. */
const raisedSpec = (spec: string, floor: string) => {
	const match = /^([~^]?)(\d+\.\d+\.\d+)$/.exec(spec);
	if (!match) return null;
	const [, prefix = '', version = ''] = match;

	return versionBelow(version, floor) ? `${prefix}${floor}` : spec;
};

const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const QUOTES = new Set(['"', "'", '`']);

/* The quote a string is open in after this character, or null outside one. */
const nextQuote = (quote: string | null, char: string, previous?: string) => {
	if (quote === null) return QUOTES.has(char) ? char : null;

	return char === quote && previous !== '\\' ? null : quote;
};

/* Where the value ends: the comma or closing bracket at its own depth,
 * skipping anything inside a string. */
const valueEnd = (text: string, start: number) => {
	let depth = 0;
	let quote: string | null = null;
	for (let index = start; index < text.length; index++) {
		const char = text[index] ?? '';
		const quoted = quote !== null;
		quote = nextQuote(quote, char, text[index - 1]);
		if (quoted || quote !== null) continue;
		if (OPENERS.has(char)) depth++;
		else if ((CLOSERS.has(char) || char === ',') && depth === 0)
			return index;
		else if (CLOSERS.has(char)) depth--;
	}

	return text.length;
};

/* The value written after a rule key, up to the comma or brace that ends it
 * at its own depth: `'error'`, `['error', { maxDepth: 2 }]`. */
const ruleValueAfter = (text: string, start: number) =>
	text.slice(start, valueEnd(text, start));

/* An entry in a rules object starts with its key at the object's
 * indentation: `'name': value` or `name: value`. */
const ENTRY_START = /^(\s*)(['"]?)([\w@$./-]+)\2\s*:/;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;

const indentOf = (line: string) => /^\s*/.exec(line)?.[0] ?? '';

/* The entries of the object a key sits in: each from the comments above it
 * to the line before the next entry's, with its key. */
const objectEntries = (lines: string[], keyLine: number) => {
	const indent = indentOf(lines[keyLine] ?? '');
	const inside = (line: string) =>
		line.trim() === '' || indentOf(line).length >= indent.length;
	let top = keyLine;
	while (top > 0 && inside(lines[top - 1] ?? '')) top--;
	let bottom = keyLine;
	while (bottom < lines.length - 1 && inside(lines[bottom + 1] ?? ''))
		bottom++;
	const starts = lines
		.map((line, index) => ({ index, match: ENTRY_START.exec(line) }))
		.filter(
			(entry) =>
				entry.index >= top &&
				entry.index <= bottom &&
				entry.match?.[1] === indent
		);
	const leadingComments = (index: number) => {
		let first = index;
		while (first > top && COMMENT.test(lines[first - 1] ?? '')) first--;

		return first;
	};

	return starts.map((entry, position) => {
		const next = starts[position + 1];

		return {
			first: leadingComments(entry.index),
			key: entry.match?.[3] ?? '',
			last: next ? leadingComments(next.index) - 1 : bottom
		};
	});
};

const isSorted = (keys: string[]) =>
	keys.every((key, index) => index === 0 || (keys[index - 1] ?? '') <= key);

/* A renamed rule moved to where it sorts, when the rules around it were
 * sorted (a config that sorts its keys would flag it otherwise), comments
 * above it and lines below it travelling with it. */
const keepRuleOrder = (text: string, key: string) => {
	const lines = text.split('\n');
	/* An index after the moving block is removed. */
	const shifted = (index: number, block: { first: number; last: number }) =>
		index > block.last ? index - (block.last - block.first + 1) : index;
	const moveAt = (current: string[], keyLine: number) => {
		const entries = objectEntries(current, keyLine);
		const moving = entries.find((entry) => entry.key === key);
		const others = entries.filter((entry) => entry !== moving);
		const lastOther = others.at(-1);
		if (!moving || !lastOther) return current;
		if (!isSorted(others.map((entry) => entry.key))) return current;
		const next = others.find((entry) => entry.key > key);
		const insertAt = next
			? shifted(next.first, moving)
			: shifted(lastOther.last, moving) + 1;
		const block = current.slice(moving.first, moving.last + 1);
		const without = [
			...current.slice(0, moving.first),
			...current.slice(moving.last + 1)
		];

		return [
			...without.slice(0, insertAt),
			...block,
			...without.slice(insertAt)
		];
	};
	/* From the bottom up: moving an entry within its object never shifts
	 * the lines of an object above it. */
	const places = lines
		.flatMap((line, index) =>
			ENTRY_START.exec(line)?.[3] === key ? [index] : []
		)
		.reverse();

	return places.reduce(moveAt, lines).join('\n');
};

const NO_CYCLE_PLUGIN = 'eslint-plugin-absolute';
const NO_CYCLE_FLOOR = '0.16.1';

/* The name a flat config gives eslint-plugin-absolute: `absolute` in
 * `plugins: { absolute: fixupPluginRules(absolutePlugin) }`. */
const absolutePluginAlias = (config: string) => {
	const imported =
		new RegExp(
			`import\\s+([\\w$]+)\\s+from\\s+['"]${escapeRegExp(NO_CYCLE_PLUGIN)}['"]`
		).exec(config)?.[1] ??
		new RegExp(
			`([\\w$]+)\\s*=\\s*require\\(\\s*['"]${escapeRegExp(NO_CYCLE_PLUGIN)}['"]\\s*\\)`
		).exec(config)?.[1];
	if (!imported) return null;
	const named = new RegExp(
		`(?:^|[{,\\s])(['"]?)([\\w$@/-]+)\\1\\s*:\\s*(?:[\\w$.]+\\(\\s*)?${escapeRegExp(imported)}\\b`,
		'm'
	).exec(config);
	if (named?.[2]) return named[2];

	return new RegExp(`[{,]\\s*${escapeRegExp(imported)}\\s*[,}]`).test(config)
		? imported
		: null;
};

const noCycle: Replacement = {
	id: 'eslint-no-cycle',
	find: async (project) => {
		const configs = await Promise.all(
			ESLINT_CONFIGS.map(async (path) => ({
				path,
				text: await project.readText(path)
			}))
		);
		const found = configs.find(
			(config) =>
				config.text !== null &&
				/(['"])import\/no-cycle\1\s*:/.test(config.text)
		);
		if (!found?.text) return null;
		const { path, text } = found;
		const keys = [...text.matchAll(/(['"])import\/no-cycle\1\s*:/g)];
		const options = keys
			.map((key) =>
				ruleValueAfter(text, (key.index ?? 0) + key[0].length)
			)
			.join(' ');
		const alias = absolutePluginAlias(text);
		const manifestText = await project.readText('package.json');
		const manifest = manifestText ? readJson(manifestText) : null;
		const declared = manifest
			? dependencySpec(manifest, NO_CYCLE_PLUGIN)
			: null;
		const raised = declared
			? raisedSpec(declared.spec, NO_CYCLE_FLOOR)
			: null;
		const already =
			alias !== null &&
			new RegExp(`(['"])${escapeRegExp(alias)}/no-cycle\\1\\s*:`).test(
				text
			);
		const blockedReason = () => {
			if (!alias)
				return `${path} doesn't load ${NO_CYCLE_PLUGIN}; add it to the config first.`;
			if (/\b(commonjs|amd)\s*:\s*true/.test(options))
				return 'import/no-cycle follows require() here (commonjs or amd); absolute/no-cycle follows ES imports only.';
			if (already)
				return `${path} has both rules; remove import/no-cycle by hand.`;
			if (!declared || !raised)
				return `package.json doesn't pin ${NO_CYCLE_PLUGIN} to a version this can raise; set it to ${NO_CYCLE_FLOOR} or later.`;

			return null;
		};
		const blocked = blockedReason();
		const configEdit = (name: string) => ({
			after: keepRuleOrder(
				text.replace(
					/(['"])import\/no-cycle\1(\s*:)/g,
					(_match, quote: string, colon: string) =>
						`${quote}${name}/no-cycle${quote}${colon}`
				),
				`${name}/no-cycle`
			),
			before: text,
			path
		});
		const manifestEdit = () => {
			if (!manifest || !manifestText || !declared || !raised) return [];
			if (raised === declared.spec) return [];
			const section = manifest[declared.field];

			return [
				{
					after: writeJsonLike(manifestText, {
						...manifest,
						[declared.field]: {
							...(isRecord(section) ? section : {}),
							[NO_CYCLE_PLUGIN]: raised
						}
					}),
					before: manifestText,
					path: 'package.json'
				}
			];
		};
		const edits: ReplacementEdit[] =
			blocked || !alias ? [] : [configEdit(alias), ...manifestEdit()];

		return {
			blocked,
			edits,
			equivalence:
				"Same options and the same job, resolved as the project's TypeScript resolves imports. It reports cycles import/no-cycle could not see (with the default resolver it never followed a .ts import), so a project can have findings it did not have before.",
			evidence:
				"Embroidery Place: the whole lint went from 66 s and 4.4 GB (or out of heap on a developer machine) to 13-19 s and 1.8-2.3 GB, with every other finding unchanged; planted TypeScript and JavaScript cycles both reported. PAAS's control plane (3,428 files): 20 s, 6 real cycles the original missed.",
			id: 'eslint-no-cycle',
			install: edits.some((edit) => edit.path === 'package.json'),
			location: path,
			replacement: alias ? `${alias}/no-cycle` : 'absolute/no-cycle',
			replaces: 'import/no-cycle',
			title: 'Import cycles, found the way TypeScript resolves imports',
			verify: {
				after: ['eslint', '.', '-f', 'json'],
				before: ['eslint', '.', '-f', 'json'],
				compare: 'eslint-json',
				renamedRules: {
					'import/no-cycle': alias
						? `${alias}/no-cycle`
						: 'absolute/no-cycle'
				}
			}
		};
	}
};

/* vue-tsc as a type check: `vue-tsc --noEmit [flags]`, not a build. */
const VUE_TSC = /\bvue-tsc((?:\s+(?!&&|\|\||;)[^\s;&|]+)*)/;
const VUE_TSC_EMITS =
	/(^|\s)(-b|--build|-w|--watch|--declaration|--emitDeclarationOnly|-d)(\s|=|$)/;
const VUE_CHECK = '@absolutejs/vue-check';
const VUE_CHECK_SPEC = '^0.4.0';

const vueTsc: Replacement = {
	id: 'vue-tsc',
	find: async (project) => {
		const manifestText = await project.readText('package.json');
		const manifest = manifestText ? readJson(manifestText) : null;
		const scripts =
			manifest && isRecord(manifest.scripts) ? manifest.scripts : null;
		if (!manifest || !manifestText || !scripts) return null;
		const using = Object.entries(scripts).filter(
			(entry): entry is [string, string] =>
				typeof entry[1] === 'string' && VUE_TSC.test(entry[1])
		);
		if (using.length === 0) return null;
		const absolute =
			dependencySpec(manifest, '@absolutejs/absolute') !== null &&
			(await project.readText('absolute.config.ts')) !== null;
		const vueTscSpec = dependencySpec(manifest, 'vue-tsc')?.spec ?? '';
		const vueTscMajor = /(\d+)/.exec(vueTscSpec)?.[1];
		const flags = using.map(([, command]) =>
			(VUE_TSC.exec(command)?.[1] ?? '').trim()
		);
		const emitting = flags.some(
			(flag) =>
				!/(^|\s)--noEmit(\s|$)/.test(flag) || VUE_TSC_EMITS.test(flag)
		);
		/* `absolute typecheck` checks the project as its config describes it;
		 * only a plain whole-project check maps onto it exactly. */
		const plain = flags.every((flag) =>
			/^--noEmit(\s+(-p|--project)\s+(\.\/)?tsconfig\.json)?$/.test(flag)
		);
		const target = absolute && plain ? 'absolute typecheck' : 'vue-check';
		const blockedReason = () => {
			if (emitting)
				return 'A script runs vue-tsc to build or emit (no --noEmit, or -b/--watch/--declaration); vue-check only checks.';
			if (vueTscMajor !== '3')
				return `vue-check runs the project's own vue-tsc 3 codegen; this project has vue-tsc ${vueTscSpec || 'undeclared'}.`;

			return null;
		};
		const blocked = blockedReason();
		const swapped = (command: unknown) =>
			typeof command === 'string'
				? command.replace(VUE_TSC, (_match, rest: string) =>
						target === 'absolute typecheck'
							? 'absolute typecheck'
							: `vue-check${rest}`
					)
				: command;
		const manifestEdit = () => {
			const rewritten = Object.fromEntries(
				Object.entries(scripts).map(([name, command]) => [
					name,
					swapped(command)
				])
			);
			const devDependencies = isRecord(manifest.devDependencies)
				? manifest.devDependencies
				: {};
			const needsPackage =
				target === 'vue-check' &&
				dependencySpec(manifest, VUE_CHECK) === null;

			return {
				after: writeJsonLike(manifestText, {
					...manifest,
					...(needsPackage
						? {
								devDependencies: Object.fromEntries(
									Object.entries({
										...devDependencies,
										[VUE_CHECK]: VUE_CHECK_SPEC
									}).sort(([left], [right]) =>
										left.localeCompare(right)
									)
								)
							}
						: {}),
					scripts: rewritten
				}),
				before: manifestText,
				path: 'package.json'
			};
		};
		const edits: ReplacementEdit[] = blocked ? [] : [manifestEdit()];
		const [first] = using;

		return {
			blocked,
			edits,
			equivalence:
				"The same errors vue-tsc reports, from the project's own Vue codegen, checked by Bun's native checker; the same flags. Needs Bun 1.4.4 or later to run.",
			evidence:
				"Identical errors to vue-tsc on 11 real Vue projects (every code, message, file, line and column) and 251 of 252 of Vue language-tools' conformance cases; vben: 23.2 s and 1,445 MB → 4.5 s and 447 MB.",
			id: 'vue-tsc',
			install: edits.length > 0 && target === 'vue-check',
			location: `package.json scripts.${first?.[0] ?? ''}`,
			replacement: target,
			replaces: 'vue-tsc --noEmit',
			title: "Vue type checks on Bun's checker",
			verify: first
				? {
						after: ['bun', 'run', first[0]],
						before: ['bun', 'run', first[0]],
						compare: 'diagnostics'
					}
				: null
		};
	}
};

export const TOOLING_REPLACEMENTS: readonly Replacement[] = [noCycle, vueTsc];

/** Every replacement that applies to this project, ready to show or apply. */
export const findReplacements = async (project: ProjectReader) =>
	(
		await Promise.all(
			TOOLING_REPLACEMENTS.map((replacement) => replacement.find(project))
		)
	).filter((finding): finding is ReplacementFinding => finding !== null);

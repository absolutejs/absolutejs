import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { normalizePath } from '../utils/normalizePath';
import type { BuildConfig, BuildOutput, BunPlugin } from 'bun';
import { logWarn } from '../utils/logger';

/** An import of a name its module does not export, as webpack has it: the
 *  name is `undefined` and the build warns, where Bun fails the build.
 *
 *  A converted Next app (or a dependency of one) can carry such an import
 *  for years, since webpack only ever warned: `next-seo`'s moved
 *  `DefaultSeo`, a package importing a `default` that zustand dropped
 *  (the Next corpus: cms-datocms, cms-tina, with-next-seo). Failing the
 *  build on code that works in Next is the wrong place to find out.
 *
 *  A pass that fails with nothing but such errors runs once more, with the
 *  importers' imports of those modules pointed at a stand-in: everything
 *  the module exports, and each missing name as `undefined`. A build
 *  without them never sees this plugin. */

type MissingExport = {
	importer: string;
	module: string;
	name: string;
};

const MISSING_EXPORT = /^No matching export in "(.+)" for import "(.+)"$/;
const NAMESPACE = 'absolute-missing-export';
const STAND_IN_SUFFIX = '.absolute-missing-export-';
const STAND_IN_PATTERN = /\.absolute-missing-export-\d+\.js$/;
const IMPORT_DECLARATION =
	/(?:import|export)\s+([^;]*?)\s+from\s*["']([^"']+)["']/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

type BuildLog = BuildOutput['logs'][number];

/* The module a message names, as a path. On Windows the message's path
 * resolves under the current drive as well as its own (`D:\C:\…`), so
 * the path is taken from its last drive. */
const fromMessagePath = (path: string) => {
	const resolved = resolve(path);
	if (process.platform !== 'win32') return resolved;
	const drives = [...resolved.matchAll(/[A-Za-z]:[\\/]/g)];
	const last = drives.at(-1);

	return last?.index ? resolved.slice(last.index) : resolved;
};

/** The missing exports a failed build reports, or none if it failed for
 *  anything else as well. */
export const missingExportsOf = (logs: BuildLog[]) => {
	const errors = logs.filter((log) => log.level === 'error');
	const missing = errors.flatMap((log) => {
		const match = MISSING_EXPORT.exec(log.message);
		const importer = log.position?.file;
		if (!match || !importer) return [];
		const [, module = '', name = ''] = match;

		return [
			{
				importer: resolve(importer),
				module: fromMessagePath(module),
				name
			}
		];
	});

	return missing.length === errors.length ? missing : [];
};

/* The specifiers in `source` an import or re-export of `name` comes from. */
const specifiersNaming = (source: string, name: string) =>
	[...source.matchAll(IMPORT_DECLARATION)]
		.filter(([, bindings = '']) =>
			name === 'default'
				? /^\s*[A-Za-z_$][\w$]*\s*(?:,|$)/.test(bindings) ||
					/\bdefault\b/.test(bindings)
				: new RegExp(
						`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`
					).test(bindings)
		)
		.map(([, , specifier = '']) => specifier);

const realPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

/* Of the specifiers that could be the one, those that resolve to the
 * module the error names. Several imports can bind a `default`; only one
 * of them is missing it. Resolution here may pick a different condition
 * than the build did, so when none matches, all of them are kept. */
const specifiersFor = (
	importer: string,
	module: string,
	candidates: string[]
) => {
	if (candidates.length < 2) return candidates;
	const target = realPath(module);
	const matching = candidates.filter((specifier) => {
		try {
			return (
				realPath(Bun.resolveSync(specifier, dirname(importer))) ===
				target
			);
		} catch {
			return false;
		}
	});

	return matching.length > 0 ? matching : candidates;
};

type Stand = { module: string; names: Set<string> };

const addMissing = (
	specifiers: Map<string, Stand>,
	specifier: string,
	{ module, name }: MissingExport
) => {
	const stand = specifiers.get(specifier) ?? {
		module,
		names: new Set<string>()
	};
	stand.names.add(name);
	specifiers.set(specifier, stand);
};

const standIns = (missing: MissingExport[]) => {
	const byImporter = new Map<string, Map<string, Stand>>();
	for (const entry of missing) {
		const { importer, module, name } = entry;
		const specifiers = byImporter.get(importer) ?? new Map<string, Stand>();
		const candidates = specifiersNaming(
			readFileSync(importer, 'utf8'),
			name
		);
		specifiersFor(importer, module, candidates).forEach((specifier) =>
			addMissing(specifiers, specifier, entry)
		);
		byImporter.set(importer, specifiers);
	}

	return byImporter;
};

const exportsOf = (path: string) => {
	try {
		return new Bun.Transpiler({ loader: 'js' }).scan(
			readFileSync(path, 'utf8')
		).exports;
	} catch {
		return [];
	}
};

const standInSource = ({ module, names }: Stand) => {
	const target = JSON.stringify(`./${basename(module)}`);
	const lines = [`export * from ${target};`];
	if (!names.has('default') && exportsOf(module).includes('default'))
		lines.push(`export { default } from ${target};`);
	[...names].forEach((name, index) => {
		if (name === 'default') lines.push('export default undefined;');
		else if (IDENTIFIER.test(name))
			lines.push(`export const ${name} = undefined;`);
		else
			lines.push(
				`const missing${index} = undefined;`,
				`export { missing${index} as ${JSON.stringify(name)} };`
			);
	});

	return lines.join('\n');
};

export const createMissingExportsPlugin = (
	missing: MissingExport[]
): BunPlugin => {
	const byImporter = standIns(missing);
	const stands = new Map<string, Stand>();
	const paths = new Map<string, string>();

	return {
		name: NAMESPACE,
		setup(build) {
			/* A stand-in is served as a file beside the module it stands in
			 * for and imports it as `./name`, which this plugin resolves to
			 * the module's path itself. Left to Bun, Windows resolved the
			 * absolute path against the current drive (`D:\C:\…`) and the
			 * relative one not at all. */
			build.onResolve({ filter: /.*/ }, (args) => {
				// A stand-in's own import of its module is answered here:
				// Bun on Windows resolves no import from a plugin-served file.
				const from = stands.get(normalizePath(args.importer));
				if (from && args.path === `./${basename(from.module)}`)
					return { path: from.module };
				const stand = byImporter.get(args.importer)?.get(args.path);
				if (stand === undefined) return undefined;
				const key = `${stand.module}?${[...stand.names].sort().join(',')}`;
				const path =
					paths.get(key) ??
					`${stand.module}${STAND_IN_SUFFIX}${paths.size}.js`;
				paths.set(key, path);
				stands.set(normalizePath(path), stand);

				return { path };
			});
			build.onLoad({ filter: STAND_IN_PATTERN }, (args) => {
				// Bun may hand the path back with the other separator.
				const stand = stands.get(normalizePath(args.path));

				return {
					contents: stand ? standInSource(stand) : '',
					loader: 'js'
				};
			});
		}
	};
};

const warn = (missing: MissingExport[]) => {
	const root = process.cwd();
	for (const { importer, module, name } of missing)
		logWarn(
			`"${name}" is not exported by ${relative(root, module)} (imported in ${relative(root, importer)}). It is undefined there, as webpack leaves it, where Bun would fail the build.`
		);
};

/* Each pass can surface more of them: Bun stops linking a module at its
 * first file in error, so a second importer shows up only once the first
 * is forgiven. A few passes cover every app the corpus holds. */
const MAX_PASSES = 5;

const buildForgiving = async (
	config: BuildConfig,
	missing: MissingExport[],
	pass: number
): Promise<{ missing: MissingExport[]; result: BuildOutput }> => {
	const result = await Bun.build({
		...config,
		plugins:
			missing.length === 0
				? config.plugins
				: [
						createMissingExportsPlugin(missing),
						...(config.plugins ?? [])
					],
		throw: false
	});
	if (result.success || pass >= MAX_PASSES) return { missing, result };
	const more = missingExportsOf(result.logs);
	if (more.length === 0) return { missing, result };

	return buildForgiving(config, [...missing, ...more], pass + 1);
};

/** `Bun.build`, but an import of a name its module does not export is
 *  `undefined` with a warning instead of a failed build. */
export const buildForgivingMissingExports = async (config: BuildConfig) => {
	// The failure is read rather than thrown, and thrown again below for a
	// caller that asked for that.
	const { missing, result } = await buildForgiving(config, [], 1);
	if (result.success && missing.length > 0)
		warn([
			...new Map(
				missing.map((entry) => [
					`${entry.importer}\0${entry.module}\0${entry.name}`,
					entry
				])
			).values()
		]);
	if (!result.success && config.throw !== false)
		throw new AggregateError(result.logs, 'Bundle failed');

	return result;
};

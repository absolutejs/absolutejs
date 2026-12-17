import {
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { localModulePath } from '../build/pageCosts';
import {
	SERVER_OUTPUTS_FILE,
	isServerOnlyBuildFile,
	productionStaticIgnorePatterns
} from '../core/serverOnlyStaticFiles';
import { OUTPUT_RECORD } from '../utils/cleanStaleOutputs';
import { getFrameworkGeneratedDir } from '../utils/generatedDir';
import { isRecord } from './config/guards';
import type { ExpectedOutput, Finding } from './frontendDoctor';

const MAX_JSON = 8 * 1024 * 1024;
const MAX_MODULE = 16 * 1024 * 1024;
const SCAN_BUDGET = 128 * 1024 * 1024;
const MAX_FILES = 20000;
const inside = (base: string, file: string) => {
	const path = relative(base, file);

	return path !== '' && !isAbsolute(path) && path.split(sep)[0] !== '..';
};
const regular = (base: string, file: string) => {
	if (!inside(base, file)) return false;
	try {
		return (
			lstatSync(file).isFile() &&
			inside(realpathSync(base), realpathSync(file))
		);
	} catch {
		return false;
	}
};
const json = (build: string, name: string) => {
	try {
		const file = join(build, name);
		if (!regular(build, file) || statSync(file).size > MAX_JSON)
			throw new Error();
		const data: unknown = JSON.parse(readFileSync(file, 'utf8'));

		return data;
	} catch {
		return null;
	}
};
const publicUrl = (build: string, file: string) =>
	`/${relative(build, file).split(sep).join('/')}`;
const failure = (label: string, detail: string) => ({
	detail,
	label,
	status: 'fail' as const
});
const assetPath = (build: string, served: string) => {
	if (
		!served.startsWith('/') ||
		served.startsWith('//') ||
		served.startsWith('/@src/') ||
		served.includes('\\')
	)
		return null;
	try {
		const clean = decodeURIComponent(served.split(/[?#]/)[0] ?? '');
		if (clean.split('/').includes('..') || clean.includes('\\'))
			return null;

		return join(build, clean);
	} catch {
		return null;
	}
};

export const reviewBuild = async (
	root: string,
	build: string,
	outputs: ExpectedOutput[]
) => {
	const checks: Finding[] = [];
	const manifest = json(build, 'manifest.json');
	if (!isRecord(manifest) || Object.keys(manifest).length > MAX_FILES)
		return [
			failure(
				'Production manifest',
				'Invalid manifest.json. Rebuild the configured buildDirectory.'
			)
		];

	for (const name of [OUTPUT_RECORD, SERVER_OUTPUTS_FILE]) {
		if (!existsSync(join(build, name))) continue;
		const data = json(build, name);
		if (
			!Array.isArray(data) ||
			data.length > MAX_FILES ||
			!data.every((item): item is string => typeof item === 'string')
		)
			return [
				failure(
					'Production outputs',
					`Invalid ${name}. Rebuild the project.`
				)
			];
		const paths = new Set(data.map((item) => resolve(build, item)));

		const missing = [...paths].filter((file) => !regular(build, file));
		if (missing.length)
			checks.push(
				failure(
					'Production outputs',
					`${missing.length} missing or unsafe files in ${
						name
					}. Rebuild and copy the complete output.`
				)
			);
	}
	const hidden = isServerOnlyBuildFile(
		productionStaticIgnorePatterns(build, Bun.main)
	);
	const modules = new Set<string>();
	const html = new Set<string>();
	const ember = join(getFrameworkGeneratedDir('ember', root), 'server');
	const expected = new Map(outputs.map((o) => [o.key, o]));
	const inspectOutput = (output: ExpectedOutput) => {
		const { kind, key, page } = output;
		const value = manifest[key];
		const role = kind === 'html' ? 'page' : kind;
		const label = `${page.framework} ${role} ${key}`;
		if (typeof value !== 'string' || !value) {
			checks.push(
				failure(
					label,
					'Missing production manifest key. Rebuild and check page names.'
				)
			);

			return;
		}
		if (kind === 'hydration') {
			const file = assetPath(build, value);
			if (
				!file ||
				!file.endsWith('.js') ||
				hidden(publicUrl(build, file)) ||
				!regular(build, file)
			)
				checks.push(
					failure(
						label,
						'Expected a public JavaScript entry for hydration.'
					)
				);

			return;
		}
		const base = page.framework === 'ember' ? ember : build;
		const valid =
			isAbsolute(value) &&
			regular(base, value) &&
			inside(realpathSync(root), realpathSync(value));
		if (!valid || !value.endsWith(kind === 'server' ? '.js' : '.html'))
			checks.push(
				failure(
					label,
					'Missing or misplaced server file. Build for the current project location.'
				)
			);
		else if (kind === 'html') html.add(value);
		else if (page.framework !== 'ember' && !hidden(publicUrl(build, value)))
			checks.push(
				failure(
					label,
					'The SSR bundle is outside the server-only static exclusions. Check server-outputs.json.'
				)
			);
	};
	outputs.forEach(inspectOutput);
	let bad = 0;
	const inspectTarget = ([key, value]: [string, unknown]) => {
		if (typeof value !== 'string' || !value) {
			bad++;

			return;
		}
		if (/^https?:\/\//i.test(value)) return;
		const output = expected.get(key);
		if (output && output.kind !== 'hydration') return;
		if (isAbsolute(value) && inside(build, value)) {
			if (!regular(build, value) || output?.kind === 'hydration') bad++;

			return;
		}
		const file = assetPath(build, value);
		if (!file || !regular(build, file) || hidden(publicUrl(build, file))) {
			bad++;

			return;
		}
		if (/\.m?js$/.test(file)) modules.add(file);
	};
	Object.entries(manifest).forEach(inspectTarget);
	if (bad)
		checks.push(
			failure(
				'Production assets',
				`${
					bad
				} invalid, private or missing manifest targets. Rebuild and verify copied assets.`
			)
		);
	let remaining = SCAN_BUDGET;
	let incomplete = false;
	const read = (file: string) => {
		const { size } = statSync(file);
		if (size > remaining || size > MAX_MODULE) {
			incomplete = true;

			return null;
		}
		remaining -= size;

		return readFileSync(file, 'utf8');
	};
	const missing = new Set<string>();
	const visit = (file: string) => {
		if (modules.size + missing.size >= MAX_FILES) {
			incomplete = true;

			return;
		}
		if (!regular(build, file) || hidden(publicUrl(build, file)))
			missing.add(file);
		else if (/\.m?js$/.test(file)) modules.add(file);
	};
	for (const page of html) {
		const text = read(page);
		if (text === null) continue;
		const link = (url: string | null) => {
			if (!url?.startsWith('/') || url.startsWith('//')) return;
			const file = assetPath(build, url);
			if (file) visit(file);
			else if (missing.size < MAX_FILES) missing.add(url);
		};
		// eslint-disable-next-line no-await-in-loop -- Bound peak memory to one HTML response.
		await new HTMLRewriter()
			.on('script[src]', {
				element(element) {
					link(element.getAttribute('src'));
				}
			})
			.on('link[href]', {
				element(element) {
					if (
						element.getAttribute('rel')?.toLowerCase() ===
						'stylesheet'
					)
						link(element.getAttribute('href'));
				}
			})
			.transform(new Response(text))
			.arrayBuffer();
	}
	const scanner = new Bun.Transpiler({ loader: 'js' });
	const scanModule = (file: string) => {
		const source = read(file);
		if (source === null) return;
		try {
			scanner.scanImports(source).forEach((entry) => {
				if (
					entry.kind !== 'import-statement' &&
					entry.kind !== 'dynamic-import'
				)
					return;
				const dependency = localModulePath(build, file, entry.path);
				if (dependency) visit(dependency);
			});
		} catch {
			incomplete = true;
		}
	};
	for (const file of modules) {
		if (modules.size > MAX_FILES) break;
		scanModule(file);
	}
	if (missing.size)
		checks.push(
			failure(
				'Browser dependencies',
				`${
					missing.size
				} missing or private local imports, scripts or stylesheets. Check deployed chunks and public assets.`
			)
		);
	if (incomplete || modules.size > MAX_FILES)
		checks.push({
			detail: 'Some files exceeded the inspection limits or could not be parsed.',
			label: 'Browser dependencies',
			status: 'warn'
		});
	if (!checks.length)
		checks.push({
			detail: `${outputs.length} page outputs and ${
				modules.size
			} browser modules checked on disk.`,
			label: 'Production frontend',
			status: 'ok'
		});

	return checks;
};

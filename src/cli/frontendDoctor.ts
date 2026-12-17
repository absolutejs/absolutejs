import { existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import type { BuildConfig } from '../../types/build';
import { resolveFileRoutes, scanFileRoutes } from '../build/fileRoutes';
import { PAGE_PATTERNS, scanConventions } from '../build/scanConventions';
import { scanServerOnlyPages } from '../build/scanServerOnlyPages';
import { toPascal } from '../utils/stringModifiers';
import { validateSafePath } from '../utils/validateSafePath';
import { FRAMEWORK_PACKAGES } from './add/dependencies';
import { getRecord, getString } from './config/guards';
import { readManifest, resolvePackageJson } from './typeGraphCoherence';
import { reviewBuild } from './frontendOutputs';

export type Frontend = keyof typeof PAGE_PATTERNS;
export type Finding = {
	label: string;
	status: 'ok' | 'warn' | 'fail';
	detail: string;
};
type Page = {
	framework: Frontend;
	name: string;
	source: string;
	serverOnly?: boolean;
};
type ScanResult = {
	checks: Finding[];
	enabled: boolean;
	framework: Frontend;
	pages: Page[];
};
export type ExpectedOutput = {
	kind: 'server' | 'html' | 'hydration';
	key: string;
	page: Page;
};

const frameworks = Object.keys(PAGE_PATTERNS).filter((key): key is Frontend =>
	Object.hasOwn(PAGE_PATTERNS, key)
);
export const FRAMEWORK_FIELDS = frameworks.map(
	(framework) => `${framework}Directory`
);

const directory = (root: string, path: string) => {
	const absolute = validateSafePath(path, root);
	if (existsSync(absolute))
		validateSafePath(realpathSync(absolute), realpathSync(root));

	return absolute;
};

const runtimeChecks = (root: string, framework: Frontend) => {
	const req = createRequire(join(root, 'package.json'));
	const metadata = (name: string, from = req) => {
		const file = resolvePackageJson(from, name);

		return file ? readManifest(file) : null;
	};
	const peers = getRecord(
		metadata('@absolutejs/absolute'),
		'peerDependencies'
	);
	const checks: Finding[] = [];
	const versions = new Map<string, string>();
	const packages =
		framework === 'ember'
			? ['ember-source']
			: FRAMEWORK_PACKAGES[framework].dependencies;
	const inspectPackage = (name: string) => {
		const optional = [
			'vue-router',
			'@angular/router',
			'@absolutejs/scoped-state'
		].includes(name);
		const version = getString(metadata(name), 'version');
		const range = getString(peers, name);
		const label = `${framework} dependency ${name}`;
		if (!version) {
			if (!optional)
				checks.push({
					detail: `Install ${name} for this frontend.`,
					label,
					status: 'fail'
				});
		} else {
			versions.set(name, version);
			if (range && !Bun.semver.satisfies(version, range))
				checks.push({
					detail: `Installed version does not satisfy ${range}.`,
					label,
					status: 'fail'
				});
		}
	};
	packages.forEach(inspectPackage);
	if (framework === 'vue') {
		const vue = resolvePackageJson(req, 'vue');
		const compiler = getString(
			metadata('@vue/compiler-sfc') ??
				(vue
					? metadata('@vue/compiler-sfc', createRequire(vue))
					: null),
			'version'
		);
		if (!compiler)
			checks.push({
				detail: 'Install @vue/compiler-sfc matching vue.',
				label: 'Vue compiler',
				status: 'fail'
			});
		else versions.set('@vue/compiler-sfc', compiler);
	}
	const pair: string[] = [];
	if (framework === 'react') pair.push('react', 'react-dom');
	if (framework === 'vue') pair.push('vue', '@vue/compiler-sfc');
	if (framework === 'angular')
		pair.push(
			...[...versions.keys()].filter((name) => name !== '@angular/ssr')
		);
	if (
		new Set(pair.map((name) => versions.get(name)).filter(Boolean)).size > 1
	)
		checks.push({
			detail: `Align the installed versions of ${pair.join(', ')}.`,
			label: `${framework} versions`,
			status: 'fail'
		});
	if (!checks.length && versions.size)
		checks.push({
			detail: `${versions.size} installed frontend packages checked.`,
			label: `${framework} dependencies`,
			status: 'ok'
		});

	return checks;
};

const outputPlan = (pages: Page[], root: string, production: boolean) => {
	const outputs: ExpectedOutput[] = [];
	const checks: Finding[] = [];
	const server =
		production &&
		pages.some((p) => !['html', 'htmx', 'ember'].includes(p.framework))
			? scanServerOnlyPages(root)
			: undefined;
	const planPage = (page: Page) => {
		const { framework, name } = page;
		if (framework === 'html' || framework === 'htmx') {
			outputs.push({ key: name, kind: 'html', page });

			return;
		}
		const key = toPascal(name);
		if (framework !== 'react') outputs.push({ key, kind: 'server', page });
		if (framework === 'ember') return;
		const only =
			page.serverOnly ||
			server?.[framework].has(key) ||
			server?.[framework].has(name);
		if (!only)
			outputs.push({ key: `${key}Index`, kind: 'hydration', page });
	};
	pages.forEach(planPage);
	const seen = new Map<string, ExpectedOutput>();
	for (const output of outputs) {
		const prior = seen.get(output.key);
		if (prior && prior.page.source !== output.page.source)
			checks.push({
				detail: `${output.key} is shared by ${
					prior.page.framework
				} and ${output.page.framework}. Use unique page names.`,
				label: 'Page manifest collision',
				status: production ? 'fail' : 'warn'
			});
		seen.set(output.key, output);
	}

	return { checks, outputs };
};

export const frontendChecks = async (
	config: BuildConfig,
	root: string,
	production: boolean
) => {
	const checks: Finding[] = [];
	const pages: Page[] = [];
	const active: Frontend[] = [];
	const inspectFramework = async (framework: Frontend) => {
		const localChecks: Finding[] = [];
		const localPages: Page[] = [];
		const result: ScanResult = {
			checks: localChecks,
			enabled: false,
			framework,
			pages: localPages
		};
		const field = `${framework}Directory`;
		const path: unknown = Reflect.get(config, field);
		if (path === undefined) return result;
		const label = `${framework} pages`;
		if (typeof path !== 'string' || !path.trim()) {
			localChecks.push({
				detail: `${field} must be a nonempty directory path.`,
				label,
				status: 'fail'
			});

			return result;
		}
		try {
			const dir = directory(root, path);
			if (!statSync(dir).isDirectory()) throw new Error();
			const pageRoot = directory(root, join(dir, 'pages'));
			const { pageFiles } = await scanConventions(
				pageRoot,
				PAGE_PATTERNS[framework]
			);
			pageFiles.forEach((source) => {
				const stem = basename(source, extname(source));
				localPages.push({
					framework,
					name:
						framework === 'react'
							? (stem.split('.')[0] ?? stem)
							: stem,
					source
				});
			});
			result.enabled = true;
			localChecks.push({ detail: path, label, status: 'ok' });
			localChecks.push(...runtimeChecks(root, framework));
		} catch {
			localChecks.push({
				detail: `Check ${
					field
				} and its pages directory. Use a readable directory inside this project.`,
				label,
				status: 'fail'
			});
		}

		return result;
	};
	const results = await Promise.all(frameworks.map(inspectFramework));
	for (const result of results) {
		checks.push(...result.checks);
		pages.push(...result.pages);
		if (result.enabled) active.push(result.framework);
	}
	if (!active.length) return checks;
	try {
		for (const route of resolveFileRoutes(config, root)?.roots ?? [])
			directory(root, route.dir);
		const scan = scanFileRoutes(config, root);
		if (scan.problems.length)
			checks.push({
				detail: `${
					scan.problems.length
				} route configuration problems. Run absolute build for locations.`,
				label: 'File routes',
				status: 'fail'
			});
		pages.push(...scan.routes);
		const checkEntries = (framework: Frontend) => {
			if (
				!pages.some((page) => page.framework === framework) &&
				!config.islands
			)
				checks.push({
					detail: 'No pages or file routes found. Check pages/ and the configured directory.',
					label: `${framework} entry points`,
					status: 'warn'
				});
		};
		active.forEach(checkEntries);
		const plan = outputPlan(pages, root, production);
		checks.push(...plan.checks);
		if (!production) return checks;

		const build = directory(root, config.buildDirectory ?? 'build');
		if (!existsSync(join(build, 'manifest.json')))
			return [
				...checks,
				{
					detail: 'No manifest.json in buildDirectory. Run absolute build with this configuration.',
					label: 'Production manifest',
					status: 'fail' as const
				}
			];
		checks.push(...(await reviewBuild(root, build, plan.outputs)));
	} catch {
		checks.push({
			detail: 'Cannot inspect routes or build outputs. Check project paths and run absolute build.',
			label: 'Frontend configuration',
			status: 'fail'
		});
	}

	return checks;
};

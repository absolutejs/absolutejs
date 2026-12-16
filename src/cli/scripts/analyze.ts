import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { loadConfig } from '../../utils/loadConfig';
import { formatBytes } from '../../utils/formatBytes';
import { colors, padLine } from '../tuiPrimitives';
import { evaluateBudgets, type SizeBudgets } from '../../utils/sizeBudgets';
import { groupModules } from './moduleSizes';
import { reportPageCosts } from './pageCostTable';
import {
	printModuleReport,
	readBundleReports,
	sourcemapHint,
	treemapHtml
} from './treemap';

const BASELINE_FILE = '.absolute-size-baseline.json';
const TREEMAP_FILE = 'absolute-treemap.html';
const TOP_CHANGES = 12;
const CATEGORY_WIDTH = 16;
const SIZE_WIDTH = 12;
const CHANGE_WIDTH = 10;

const CATEGORY_ORDER = [
	'Pages',
	'Hydration',
	'Client',
	'Islands',
	'Shared chunks',
	'CSS'
];

const categoryOf = (key: string) => {
	if (key.startsWith('Island')) return 'Islands';
	if (key.startsWith('Chunk')) return 'Shared chunks';
	if (key.endsWith('CSS')) return 'CSS';
	if (key.endsWith('Index')) return 'Hydration';
	if (key.endsWith('Client')) return 'Client';

	return 'Pages';
};

const fileSize = (path: string) => {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
};

/* A manifest value is one of two things, and this used to handle only
 * the first:
 *
 *   /chunk-g1m5mt8e.js                    a web path, served from the
 *                                         build directory
 *   /Users/me/app/build/svelte/server/…   an absolute filesystem path,
 *                                         which the project's server
 *                                         `import`s
 *
 * Both start with `/`, so stripping that and joining under the build
 * directory turned every server entry into a path that does not exist,
 * and `fileSize` answered 0. Measured on this repository's example app:
 * 14 of 57 entries read as zero, hiding 2,477 KB — including the two
 * largest things in the build, a 1.3 MB Vue page and a 1.08 MB Ember
 * one. The report claimed 705 KB for a 3.2 MB build and showed `Pages
 * 346 B`, because the real page bundles were all among the zeros.
 *
 * The build-relative reading is tried first: it is the common case, and
 * a web path must not be allowed to match something at the filesystem
 * root by coincidence. */
const resolveManifestValue = (manifestDir: string, value: string) => {
	const underBuild = join(manifestDir, value.replace(/^\//, ''));
	if (existsSync(underBuild)) return underBuild;

	return existsSync(value) ? value : underBuild;
};

const readSizes = (manifestDir: string) => {
	const manifestPath = join(manifestDir, 'manifest.json');
	if (!existsSync(manifestPath)) return null;
	const manifest: Record<string, string> = JSON.parse(
		readFileSync(manifestPath, 'utf-8')
	);
	const sizes: Record<string, number> = {};
	for (const [key, value] of Object.entries(manifest)) {
		sizes[key] = fileSize(resolveManifestValue(manifestDir, value));
	}

	return sizes;
};

const readBaseline = (cwd: string) => {
	const path = join(cwd, BASELINE_FILE);
	if (!existsSync(path)) return null;
	try {
		const parsed: Record<string, number> = JSON.parse(
			readFileSync(path, 'utf-8')
		);

		return parsed;
	} catch {
		return null;
	}
};

const signedBytes = (value: number) => {
	if (value > 0) return `+${formatBytes(value)}`;
	if (value < 0) return `-${formatBytes(-value)}`;

	return '—';
};

const deltaColor = (value: number) => {
	if (value > 0) return colors.red;
	if (value < 0) return colors.green;

	return colors.dim;
};

const categoryTotals = (sizes: Record<string, number>) => {
	const totals = new Map<string, number>(
		CATEGORY_ORDER.map((category) => [category, 0])
	);
	for (const [key, size] of Object.entries(sizes)) {
		const category = categoryOf(key);
		totals.set(category, (totals.get(category) ?? 0) + size);
	}

	return totals;
};

const deltaFor = (
	category: string,
	sizes: Record<string, number>,
	baseline: Record<string, number> | null
) => {
	if (!baseline) return null;
	const keys = new Set([...Object.keys(sizes), ...Object.keys(baseline)]);
	let delta = 0;
	for (const key of keys) {
		if (categoryOf(key) !== category) continue;
		delta += (sizes[key] ?? 0) - (baseline[key] ?? 0);
	}

	return delta;
};

const biggestChanges = (
	sizes: Record<string, number>,
	baseline: Record<string, number>
) => {
	const keys = new Set([...Object.keys(sizes), ...Object.keys(baseline)]);

	return [...keys]
		.map((key) => ({
			delta: (sizes[key] ?? 0) - (baseline[key] ?? 0),
			key
		}))
		.filter((entry) => entry.delta !== 0)
		.sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta))
		.slice(0, TOP_CHANGES);
};

const changeLines = (
	sizes: Record<string, number>,
	baseline: Record<string, number>
) => {
	const changes = biggestChanges(sizes, baseline);
	if (changes.length === 0) return [];

	return [
		`\n  ${colors.dim}Biggest changes${colors.reset}`,
		...changes.map(
			(change) =>
				`    ${deltaColor(change.delta)}${padLine(signedBytes(change.delta), CHANGE_WIDTH)}${colors.reset}${change.key}`
		)
	];
};

const renderRow = (label: string, size: number, delta: number | null) => {
	const deltaText =
		delta === null
			? ''
			: `  ${deltaColor(delta)}${signedBytes(delta)}${colors.reset}`;

	return `  ${padLine(label, CATEGORY_WIDTH)}${colors.dim}${padLine(formatBytes(size), SIZE_WIDTH)}${colors.reset}${deltaText}`;
};

const printReport = (
	sizes: Record<string, number>,
	baseline: Record<string, number> | null
) => {
	const totals = categoryTotals(sizes);
	const total = [...totals.values()].reduce((sum, value) => sum + value, 0);
	const lines = CATEGORY_ORDER.filter(
		(category) => (totals.get(category) ?? 0) > 0
	).map((category) =>
		renderRow(
			category,
			totals.get(category) ?? 0,
			deltaFor(category, sizes, baseline)
		)
	);
	const totalDelta = baseline
		? Object.keys({ ...sizes, ...baseline }).reduce(
				(sum, key) => sum + ((sizes[key] ?? 0) - (baseline[key] ?? 0)),
				0
			)
		: null;
	const parts = [
		lines.join('\n'),
		`  ${colors.dim}${'─'.repeat(CATEGORY_WIDTH + SIZE_WIDTH)}${colors.reset}`,
		renderRow('Total', total, totalDelta)
	];
	if (baseline) parts.push(...changeLines(sizes, baseline));
	const footer = baseline
		? `${colors.dim}vs baseline ${BASELINE_FILE} · run \`absolute analyze --save\` to update${colors.reset}`
		: `${colors.dim}no baseline yet — run \`absolute analyze --save\` to record one${colors.reset}`;
	process.stdout.write(`${parts.join('\n')}\n\n  ${footer}\n`);
};

/* The CI gate. `absolute ls --budget 50kb` has always enforced one
 * number against every page and exited 1, which covers a single
 * interactive check; what it could not do was live in the config, so the
 * number had to be repeated in every pipeline, and pages and shared
 * chunks — whose sizes mean entirely different things — had to share it.
 *
 * Passing budgets are printed too. A gate that prints nothing when it
 * passes is indistinguishable from a gate that did not run, which is how
 * a budget quietly stops being enforced. */
const runCheck = (sizes: Record<string, number>, budgets: SizeBudgets) => {
	const report = evaluateBudgets({
		budgets,
		categoryTotals: Object.fromEntries(categoryTotals(sizes)),
		entrySizes: sizes
	});

	if (
		report.passed.length === 0 &&
		report.violations.length === 0 &&
		report.problems.length === 0
	) {
		process.stdout.write(
			`${colors.dim}No size budgets set. Add \`sizeBudgets\` to your config to enforce some.${colors.reset}\n`
		);

		return;
	}

	for (const problem of report.problems)
		process.stdout.write(
			`${colors.yellow}?${colors.reset} ${problem.subject}: \`${problem.given}\` is not a size. Use bytes, or \`250kb\` / \`1.5mb\`.\n`
		);
	for (const pass of report.passed)
		process.stdout.write(
			`${colors.green}✓${colors.reset} ${pass.subject} ${formatBytes(pass.size)} ${colors.dim}of ${formatBytes(pass.limit)}${colors.reset}\n`
		);
	for (const violation of report.violations)
		process.stdout.write(
			`${colors.red}✗${colors.reset} ${violation.subject} ${formatBytes(violation.size)} ${colors.red}over ${formatBytes(violation.limit)} by ${formatBytes(violation.size - violation.limit)}${colors.reset}\n`
		);

	if (report.violations.length > 0 || report.problems.length > 0)
		process.exitCode = 1;
};

/* The module-level report, and optionally the same data as a treemap
 * written to a file. Separate from the category report rather than
 * replacing it: one says whether the build got bigger, the other says
 * which dependency did it. */
const runModules = async (buildPath: string, treemapPath?: string) => {
	/* `sourcemaps: 'external'` moves the maps here, keyed by basename, and
	 * strips the comment that would point at them. */
	const { bundles, scanned } = readBundleReports(
		buildPath,
		join(process.cwd(), 'sourcemaps')
	);
	if (bundles.length === 0) {
		process.stdout.write(sourcemapHint(buildPath, scanned));

		return;
	}
	printModuleReport(buildPath, bundles, scanned);
	if (treemapPath === undefined) return;
	const groups = groupModules(bundles.flatMap((one) => one.modules));
	const target = resolve(process.cwd(), treemapPath);
	await Bun.write(
		target,
		treemapHtml(
			groups,
			`${relative(process.cwd(), buildPath) || '.'} modules`
		)
	);
	process.stdout.write(
		`\n${colors.green}\u2713${colors.reset} Treemap written to ${relative(process.cwd(), target)}\n`
	);
};

export const runAnalyze = async (args: string[]) => {
	const cwd = process.cwd();
	const configIndex = args.indexOf('--config');
	const config = await loadConfig(
		configIndex >= 0 ? args[configIndex + 1] : undefined
	);
	const outdirIndex = args.indexOf('--outdir');
	const outdir =
		outdirIndex >= 0 ? args[outdirIndex + 1] : config.buildDirectory;
	const sizes = readSizes(resolve(cwd, outdir ?? 'build'));
	if (sizes === null) {
		process.stdout.write(
			`${colors.dim}No build found. Run \`absolute build\` first.${colors.reset}\n`
		);

		return;
	}

	if (args.includes('--save')) {
		writeFileSync(
			join(cwd, BASELINE_FILE),
			`${JSON.stringify(sizes, null, 2)}\n`
		);
		process.stdout.write(
			`${colors.green}✓${colors.reset} Saved size baseline (${Object.keys(sizes).length} entries) to ${BASELINE_FILE}\n`
		);

		return;
	}

	if (args.includes('--json')) {
		process.stdout.write(`${JSON.stringify(sizes, null, 2)}\n`);

		return;
	}

	if (args.includes('--check')) {
		runCheck(sizes, config.sizeBudgets ?? {});
		if (
			!reportPageCosts(
				resolve(cwd, outdir ?? 'build'),
				config.sizeBudgets
			)
		)
			process.exitCode = 1;

		return;
	}

	// Every page's JavaScript, following its imports (build/pageCosts.ts).
	if (args.includes('--pages')) {
		reportPageCosts(resolve(cwd, outdir ?? 'build'), config.sizeBudgets, {
			all: true
		});

		return;
	}

	/* `--modules` answers what a bundle is made OF, which the category
	 * totals above cannot: a 400KB page that should be 90KB is a question
	 * about one dependency, and `Pages 412 KB` never names it. */
	const treemapIndex = args.indexOf('--treemap');
	if (args.includes('--modules') || treemapIndex >= 0) {
		await runModules(
			resolve(cwd, outdir ?? 'build'),
			treemapIndex >= 0
				? (args[treemapIndex + 1] ?? TREEMAP_FILE)
				: undefined
		);

		return;
	}

	printReport(sizes, readBaseline(cwd));
};

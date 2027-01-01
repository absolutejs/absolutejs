/* `absolute migrate --target next`: convert a Next.js app (Pages or App Router).
 * Previews unless `--apply`; `--json` prints the plan as data. */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planNextConversion } from '../../migrate/next/plan';
import { applyNextPlan, readNextProject } from '../../migrate/next/project';

type OwnPackage = { overrides?: Record<string, string>; version: string };

const readOwnPackageAt = (candidate: string) => {
	if (!existsSync(candidate)) return undefined;
	const pkg: OwnPackage & { name?: string } = JSON.parse(
		readFileSync(candidate, 'utf8')
	);

	return pkg.name === '@absolutejs/absolute' ? pkg : undefined;
};

const ownPackage = () => {
	let { dir } = import.meta;
	for (let depth = 0; depth < 6; depth += 1) {
		const pkg = readOwnPackageAt(join(dir, 'package.json'));
		if (pkg) return pkg;
		dir = join(dir, '..');
	}
	const fallback: OwnPackage = { version: 'latest' };

	return fallback;
};

export const migrateNext = (root: string, args: string[]) => {
	const files = readNextProject(root);
	const hasPages = [...files.keys()].some((path) =>
		/^(src\/)?pages\//.test(path)
	);
	const hasApp = [...files.keys()].some((path) =>
		/^(src\/)?app\/.*page\.[jt]sx?$/.test(path)
	);
	if (!hasPages) {
		console.error(
			hasApp
				? 'This is an App Router project; its conversion is not available yet.'
				: 'No pages/ directory: not a Next.js Pages Router project.'
		);
		process.exitCode = 1;

		return;
	}
	const pkg = ownPackage();
	const plan = planNextConversion({
		elysiaVersion: pkg.overrides?.elysia ?? '2.0.0-rc.13',
		files,
		frameworkVersion: pkg.version
	});
	if (args.includes('--apply')) applyNextPlan(root, plan);
	if (args.includes('--json')) {
		console.log(
			JSON.stringify(
				{
					applied: args.includes('--apply'),
					...plan,
					writes: Object.keys(plan.writes)
				},
				null,
				2
			)
		);

		return;
	}
	const { apiRoutes, dataFunctions, pages } = plan.summary;
	console.log(`\n  Next.js Pages Router → AbsoluteJS file routes`);
	console.log(
		`  ${pages} pages, ${dataFunctions} data functions, ${apiRoutes} API routes`
	);
	const applied = args.includes('--apply');
	console.log(
		`  ${Object.keys(plan.writes).length} files ${applied ? 'written' : 'to write'}, ${plan.deletes.length} ${applied ? 'removed' : 'to remove'}${hasApp ? ' (the app/ directory is left as it is)' : ''}`
	);
	const manual = plan.findings.filter(
		(finding) => finding.severity === 'manual'
	);
	const converted = plan.findings.filter(
		(finding) => finding.severity === 'converted'
	);
	if (converted.length > 0) {
		console.log('\n  Converted, behaving differently:');
		for (const finding of converted)
			console.log(`    ${finding.file}: ${finding.message}`);
	}
	if (manual.length > 0) {
		console.log('\n  Needs a person:');
		for (const finding of manual)
			console.log(`    ${finding.file}: ${finding.message}`);
	}
	console.log(
		args.includes('--apply')
			? '\n  Done. Run `bun install`, then `absolute dev`.\n'
			: '\n  Nothing was written. Re-run with --apply to convert.\n'
	);
};

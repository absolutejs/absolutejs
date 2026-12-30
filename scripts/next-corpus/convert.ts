/* Convert one Next.js example into a copy and print the plan's findings.
 *
 *   bun scripts/next-corpus/convert.ts <example dir> <output dir>
 *
 * The output dir is replaced. The corpus run (run.ts) builds and serves it. */

import { cpSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { planNextConversion } from '../../src/migrate/next/plan';
import { applyNextPlan, readNextProject } from '../../src/migrate/next/project';

export const convertExample = (exampleDir: string, outputDir: string) => {
	const frameworkVersion: string = JSON.parse(
		readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')
	).version;
	const plan = planNextConversion({
		elysiaVersion: '2.0.0-rc.13',
		files: readNextProject(exampleDir),
		frameworkVersion
	});
	rmSync(outputDir, { force: true, recursive: true });
	cpSync(exampleDir, outputDir, {
		recursive: true,
		filter: (path) => !/\/(node_modules|\.next)(\/|$)/.test(path)
	});
	applyNextPlan(outputDir, plan, exampleDir);

	return plan;
};

if (import.meta.main) {
	const [exampleDir, outputDir] = process.argv.slice(2);
	if (!exampleDir || !outputDir)
		throw new Error('usage: convert.ts <example dir> <output dir>');
	const plan = convertExample(exampleDir, outputDir);
	console.log(
		JSON.stringify(
			{ findings: plan.findings, summary: plan.summary },
			null,
			2
		)
	);
}

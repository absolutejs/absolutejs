/* Convert one Next.js example into a copy and print the plan's findings.
 *
 *   bun scripts/next-corpus/convert.ts <example dir> <output dir>
 *
 * The output dir is replaced. The corpus run (run.ts) builds and serves it. */

import { cpSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { planPagesRouterConversion } from '../../src/migrate/next/pagesRouter';
import { applyNextPlan, readNextProject } from '../../src/migrate/next/project';

export const convertExample = (from: string, to: string) => {
	const frameworkVersion = JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')).version as string;
	const plan = planPagesRouterConversion({ elysiaVersion: '2.0.0-rc.1', files: readNextProject(from), frameworkVersion });
	rmSync(to, { force: true, recursive: true });
	cpSync(from, to, { filter: (path) => !/\/(node_modules|\.next)(\/|$)/.test(path), recursive: true });
	applyNextPlan(to, plan, from);

	return plan;
};

if (import.meta.main) {
	const [from, to] = process.argv.slice(2);
	if (!from || !to) throw new Error('usage: convert.ts <example dir> <output dir>');
	const plan = convertExample(from, to);
	console.log(JSON.stringify({ findings: plan.findings, summary: plan.summary }, null, 2));
}

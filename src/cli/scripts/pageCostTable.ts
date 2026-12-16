import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	measurePageCosts,
	pageCostReportPath,
	type PageCost
} from '../../build/pageCosts';
import { formatBytes } from '../../utils/formatBytes';
import { evaluatePageBudgets, type SizeBudgets } from '../../utils/sizeBudgets';
import { colors } from '../tuiPrimitives';

/* The per-page JavaScript table `absolute build` prints, and the page
 * budgets it enforces (build/pageCosts.ts, utils/sizeBudgets.ts). */

const ROWS_SHOWN = 20;
const NAME_WIDTH = 28;
const SIZE_WIDTH = 12;

const row = (cost: PageCost) =>
	`  ${cost.page.padEnd(NAME_WIDTH)}${formatBytes(cost.upFrontGzip).padStart(SIZE_WIDTH)}${colors.dim}${formatBytes(cost.upFrontRaw).padStart(SIZE_WIDTH)}${(cost.laterGzip > 0 ? formatBytes(cost.laterGzip) : '-').padStart(SIZE_WIDTH)}${String(cost.files).padStart(SIZE_WIDTH)}${colors.reset}`;

/** Measures the build's pages, prints them and their budgets, and keeps
 *  the report for the dev toolbar. Returns whether every budget holds. */
export const reportPageCosts = (
	buildDir: string,
	budgets: SizeBudgets | undefined,
	{ all = false }: { all?: boolean } = {}
) => {
	const report = measurePageCosts(buildDir);
	if (!report || report.pages.length === 0) return true;
	const target = pageCostReportPath(process.cwd());
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${JSON.stringify(report, null, '\t')}\n`);

	const shown = all ? report.pages : report.pages.slice(0, ROWS_SHOWN);
	const lines = [
		'',
		`  ${colors.bold}${'JavaScript per page'.padEnd(NAME_WIDTH)}${'up front'.padStart(SIZE_WIDTH)}${colors.reset}${colors.dim}${'raw'.padStart(SIZE_WIDTH)}${'later'.padStart(SIZE_WIDTH)}${'files'.padStart(SIZE_WIDTH)}${colors.reset}`,
		...shown.map(row)
	];
	if (shown.length < report.pages.length)
		lines.push(
			`  ${colors.dim}… ${report.pages.length - shown.length} more: absolute analyze --pages${colors.reset}`
		);
	lines.push(
		`  ${colors.dim}gzipped; up front = the page's entry and everything it imports, later = loaded by import()${colors.reset}`
	);

	const verdicts = evaluatePageBudgets(budgets?.pages, report.pages);
	verdicts.problems.forEach((problem) =>
		lines.push(
			`  ${colors.yellow}?${colors.reset} ${problem.subject}: \`${problem.given}\` is not a size. Use bytes, or \`60kb\` / \`1.5mb\`.`
		)
	);
	verdicts.violations.forEach((violation) =>
		lines.push(
			`  ${colors.red}✗ ${violation.subject} ${formatBytes(violation.size)} is over its budget of ${formatBytes(violation.limit)} by ${formatBytes(violation.size - violation.limit)}${colors.reset}`
		)
	);
	if (verdicts.passed.length > 0 && verdicts.violations.length === 0)
		lines.push(
			`  ${colors.green}✓${colors.reset} ${verdicts.passed.length} page budget${verdicts.passed.length === 1 ? '' : 's'} met`
		);
	process.stdout.write(`${lines.join('\n')}\n`);

	return verdicts.violations.length === 0 && verdicts.problems.length === 0;
};

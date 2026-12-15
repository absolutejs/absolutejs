/* Picks the conversion for a Next project: the App Router when it has an
 * `app/` directory, the Pages Router otherwise. */

import { planAppRouterConversion } from './appRouter';
import { type NextPlan, planPagesRouterConversion } from './pagesRouter';

export type NextConversionInput = {
	elysiaVersion: string;
	files: ReadonlyMap<string, string>;
	frameworkVersion: string;
};

const hasDir = (files: ReadonlyMap<string, string>, dir: string) =>
	[...files.keys()].some((path) => path.startsWith(`${dir}/`) || path.startsWith(`src/${dir}/`));

export const nextRouterOf = (files: ReadonlyMap<string, string>) => (hasDir(files, 'app') ? 'app' : 'pages');

export const planNextConversion = (input: NextConversionInput): NextPlan => {
	if (nextRouterOf(input.files) === 'pages') return planPagesRouterConversion(input);
	const plan = planAppRouterConversion(input);
	if (hasDir(input.files, 'pages')) {
		plan.findings.push({
			file: 'pages',
			message: 'This app uses both routers; `app/` was converted. Convert `pages/` after it (run the migration again once `app/` is gone), or move those pages into `app/` first.',
			severity: 'manual'
		});
	}

	return plan;
};

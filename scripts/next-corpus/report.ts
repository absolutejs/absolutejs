/* Turns a corpus run's results into the committed report
 * (docs/BEYOND_NEXT_PLAN.md, "Proof"):
 *
 *   bun scripts/next-corpus/report.ts <results.jsonl…> <out.md> <title>
 *     [--notes <file>]
 *
 * Takes every results file given (a Pages Router run and an App Router
 * run), keeps the last line per example, and writes the numbers the
 * migration plan tracks plus the before/after against `next start`. */

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

type PageProof = {
	consoleErrors: string[];
	hydrationErrors: string[];
	jsGzip: number;
	pageErrors: string[];
	ttfbMs: number | null;
};

type Side = {
	build?: boolean;
	buildMs?: number;
	devStartMs?: number | null;
	error?: string;
	install?: boolean;
	proof?: Record<string, PageProof>;
};

type Result = Side & {
	manual?: string[];
	name: string;
	next?: Side & { textSimilarity?: Record<string, number> };
	pages?: Record<string, number>;
	ssrErrors?: string[];
};

const given = process.argv.slice(2);
// `--notes <file>`: written findings, appended after the numbers.
const notesAt = given.indexOf('--notes');
const notesPath = notesAt === -1 ? undefined : given[notesAt + 1];
const args =
	notesAt === -1
		? given
		: given.filter(
				(_, index) => index !== notesAt && index !== notesAt + 1
			);
const title = args.pop();
const out = args.pop();
if (!title || !out || args.length === 0)
	throw new Error(
		'usage: report.ts <results.jsonl…> <out.md> <title> [--notes <file>]'
	);

const byName = new Map<string, Result>();
args.flatMap((file) =>
	readFileSync(file, 'utf8')
		.split('\n')
		.filter((line) => line.startsWith('{"name"'))
		.map((line) => {
			const result: Result = JSON.parse(line);
			byName.set(result.name, result);

			return result;
		})
);
const results = [...byName.values()].sort((left, right) =>
	left.name.localeCompare(right.name)
);

const MATCHING_TEXT = 0.9;
const PERCENT = 100;
const KILOBYTE = 1024;

const proofs = (side: Side | undefined) => Object.values(side?.proof ?? {});
const pagesRender = (result: Result) => {
	const statuses = Object.values(result.pages ?? {});

	return (
		statuses.length > 0 &&
		statuses.every((status) => status >= 200 && status < 400) &&
		!result.ssrErrors
	);
};
const hydratesClean = (result: Result) =>
	proofs(result).length > 0 &&
	proofs(result).every((page) => page.hydrationErrors.length === 0);
const consoleClean = (result: Result) =>
	proofs(result).length > 0 &&
	proofs(result).every(
		(page) =>
			page.consoleErrors.length === 0 && page.pageErrors.length === 0
	);
const similarities = (result: Result) =>
	Object.values(result.next?.textSimilarity ?? {});
const textMatches = (result: Result) =>
	similarities(result).length > 0 &&
	similarities(result).every((similarity) => similarity >= MATCHING_TEXT);

const median = (values: number[]) => {
	const sorted = values
		.filter((value) => Number.isFinite(value))
		.sort((left, right) => left - right);
	if (sorted.length === 0) return Number.NaN;
	const middle = Math.floor(sorted.length / 2);

	return sorted.length % 2 === 0
		? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
		: (sorted[middle] ?? 0);
};
const share = (count: number, total: number) =>
	`${count} of ${total} (${total === 0 ? 0 : Math.round((count / total) * PERCENT)}%)`;
const kilobytes = (bytes: number) =>
	Number.isFinite(bytes) ? `${(bytes / KILOBYTE).toFixed(1)} KB` : '–';
const millis = (value: number) =>
	Number.isFinite(value) ? `${Math.round(value)} ms` : '–';
const seconds = (value: number) =>
	Number.isFinite(value) ? `${(value / 1000).toFixed(1)} s` : '–';

/* Per example: the median over its pages, so a site with many pages does
   not outweigh one with a single page. */
const pageMedian = (
	side: Side | undefined,
	read: (page: PageProof) => number
) => median(proofs(side).map(read));
const jsOf = (side: Side | undefined) =>
	pageMedian(side, (page) => page.jsGzip);
const ttfbOf = (side: Side | undefined) =>
	pageMedian(side, (page) => page.ttfbMs ?? Number.NaN);

const compared = results.filter(
	(result) => proofs(result).length > 0 && proofs(result.next).length > 0
);
const total = results.length;

const metric = (
	name: string,
	ours: number[],
	theirs: number[],
	format: (value: number) => string
) => `| ${name} | ${format(median(ours))} | ${format(median(theirs))} |`;

// The report is committed: the machine's home directory stays out of it.
const cell = (line: string) =>
	line.replaceAll(homedir(), '~').replace(/\|/g, '\\|').slice(0, 160);
const lastLine = (text: string | undefined) =>
	cell(
		(text ?? '')
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean)
			.slice(-1)[0] ?? ''
	);
/* A build log ends in "Build step failed." and Bun prints a code frame
 * before an error's message: the reason is the message line (`TypeError:
 * …`, `error: …`), else the first line naming an error, less its
 * timestamp. */
const errorLine = (text: string | undefined) => {
	const lines = (text ?? '').split('\n').map((line) => line.trim());
	const named =
		lines.find((line) => /^(?:[A-Z]\w*Error|error):/.test(line)) ??
		lines.find(
			(line) => /error/i.test(line) && !/Build step failed/.test(line)
		);

	return named
		? cell(named.replace(/^[A-Z][a-z]{2} \d+ [\d:]+ [AP]M\s*/, ''))
		: lastLine(text);
};

const outcome = (result: Result) => {
	if (result.install === false)
		return `install failed: ${errorLine(result.error)}`;
	if (result.build === false)
		return `build failed: ${errorLine(result.error)}`;
	if (!pagesRender(result))
		return result.ssrErrors
			? `server error: ${errorLine(result.ssrErrors[0])}`
			: `pages: ${JSON.stringify(result.pages ?? {})}`;
	if (!hydratesClean(result))
		return `hydration: ${lastLine(proofs(result).flatMap((page) => page.hydrationErrors)[0])}`;
	if (!consoleClean(result))
		return `console: ${lastLine(proofs(result).flatMap((page) => [...page.consoleErrors, ...page.pageErrors])[0])}`;

	return 'ok';
};

/* The original, run only where the conversion served pages. */
const nextOutcome = (result: Result) => {
	if (!result.next) return '–';
	if (result.next.build === false) return 'build failed';
	if (proofs(result.next).length === 0) return 'no page served';
	const failing = proofs(result.next).filter(
		(page) => page.pageErrors.length > 0 || page.hydrationErrors.length > 0
	).length;

	return failing === 0 ? 'ok' : `errors on ${failing} page(s)`;
};

const exampleRow = (result: Result) => {
	const text = similarities(result);

	return `| ${result.name} | ${result.manual?.length ?? 0} | ${outcome(result)} | ${nextOutcome(result)} | ${kilobytes(jsOf(result))} | ${kilobytes(jsOf(result.next))} | ${text.length > 0 ? `${Math.round(median(text) * PERCENT)}%` : '–'} |`;
};

const lines = [
	`# ${title}`,
	'',
	'Generated by `scripts/next-corpus/report.ts` from `scripts/next-corpus/run.ts` over every',
	"example in the Next.js release's `examples/` directory: converted with `absolute migrate`,",
	'installed against a packed build of the framework, built, started, crawled from `/`, and each',
	'page loaded in Chromium. With `NEXT_CORPUS_COMPARE`, wherever the conversion served pages, the',
	'original was built and started with the same Next.js release and measured the same way (the',
	'Next.js column; `–` where it was not run). Many examples need a CMS, database or API key they',
	'do not ship; without one they fail, and they are counted as failures here.',
	'',
	'## What the migration plan tracks',
	'',
	'| | Examples |',
	'| --- | --- |',
	`| Converted with nothing left to do by hand | ${share(results.filter((result) => result.manual?.length === 0).length, total)} |`,
	`| Build | ${share(results.filter((result) => result.build).length, total)} |`,
	`| Every page crawled renders (2xx/3xx, no server error) | ${share(results.filter(pagesRender).length, total)} |`,
	`| No hydration error in the browser | ${share(results.filter(hydratesClean).length, total)} |`,
	`| No console or page error at all | ${share(results.filter(consoleClean).length, total)} |`,
	`| Text matches \`next start\` (≥ ${MATCHING_TEXT * PERCENT}% of words on every page) | ${share(results.filter(textMatches).length, results.filter((result) => similarities(result).length > 0).length)} compared |`,
	'',
	'## Against `next start`',
	'',
	`The ${compared.length} examples where both the conversion and the original served pages. Each`,
	"number is the median over examples of that example's median page.",
	'',
	'| | AbsoluteJS | Next.js |',
	'| --- | --- | --- |',
	metric(
		'JavaScript per page (gzipped, loaded before `load`)',
		compared.map((result) => jsOf(result)),
		compared.map((result) => jsOf(result.next)),
		kilobytes
	),
	metric(
		'Time to first byte',
		compared.map((result) => ttfbOf(result)),
		compared.map((result) => ttfbOf(result.next)),
		millis
	),
	metric(
		'Production build',
		compared.map((result) => result.buildMs ?? Number.NaN),
		compared.map((result) => result.next?.buildMs ?? Number.NaN),
		seconds
	),
	metric(
		'Dev start (spawn to first page served)',
		compared.map((result) => result.devStartMs ?? Number.NaN),
		compared.map((result) => result.next?.devStartMs ?? Number.NaN),
		seconds
	),
	'',
	`Less JavaScript than Next on ${share(compared.filter((result) => jsOf(result) < jsOf(result.next)).length, compared.length)} of them.`,
	'',
	'## Every example',
	'',
	'| Example | Left by hand | AbsoluteJS | Next.js | JS (ours) | JS (Next) | Text match |',
	'| --- | --- | --- | --- | --- | --- | --- |',
	...results.map(exampleRow),
	'',
	...(notesPath ? [readFileSync(notesPath, 'utf8').trim(), ''] : [])
];

writeFileSync(out, lines.join('\n'));
console.log(`${out}: ${total} examples, ${compared.length} compared`);

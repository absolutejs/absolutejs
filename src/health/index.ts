/**
 * `@absolutejs/absolute/health` — health checks of what a running AbsoluteJS
 * app depends on, for `@absolutejs/health`.
 *
 *   const checker = createHealthChecker({ checks: createAbsoluteHealthChecks() });
 *
 * Nothing to wire: the page store, the data cache store, the instance bus,
 * the image optimizer and server-action captures record themselves. These
 * judge the app's dependencies, not whether this instance can serve: keep
 * them off the readiness probe a load balancer reads (`/__absolute/ready`
 * and `registerHealthCheck` answer that).
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription,
	HealthStatus
} from '@absolutejs/health';
import {
	absoluteCounts,
	absoluteHealthEvents,
	type AbsoluteFailureKind,
	type AbsoluteHealthEvent,
	type AbsoluteHealthSeries
} from './log';

export { clearAbsoluteHealthLog, type AbsoluteHealthEvent } from './log';

export type AbsoluteHealthCheckName =
	| 'absolute_action_captures'
	| 'absolute_data_cache'
	| 'absolute_images'
	| 'absolute_instance_bus'
	| 'absolute_page_store';

export type AbsoluteHealthOptions = {
	/** Suggested status page heading, for checks you make public. */
	group?: string;
	/** The window failures are counted over. Default 15 min. */
	windowMs?: number;
	/** Failures in a row, with no success between, that fail a check. Default 3. */
	failAfter?: number;
	/** After the checks are created, how long a failing check passes (with
	 *  `observed.wouldBe`). Default 2 min. */
	graceMs?: number;
	/** Leave out checks for parts the app doesn't use. */
	exclude?: readonly AbsoluteHealthCheckName[];
	/** Per check: change its title, impact, audience, group or summary. */
	describe?: Partial<
		Record<AbsoluteHealthCheckName, Partial<HealthDescription>>
	>;
	/** Clock, for tests. */
	now?: () => number;
};

const SOURCE = '@absolutejs/absolute';

/** What a check says when it fails and when it works. */
type CheckWords = { failed: string; working: string };
type JudgeSettings = { quiet?: AbsoluteFailureKind; share?: number };

type PartObserved = {
	failing: string[];
	failures: number;
	failuresInRow: number;
	successes: number;
	windowMs: number;
};
const MINUTE = 60_000;
const DEFAULT_WINDOW_MINUTES = 15;
const DEFAULT_WINDOW_MS = DEFAULT_WINDOW_MINUTES * MINUTE;
const LAST = -1;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly AbsoluteHealthEvent['kind'][] = [
	'credentials',
	'schema',
	'unsubscribed'
];
const REASONS: Partial<Record<AbsoluteFailureKind, string>> = {
	busy: ': it is rate limiting or out of capacity',
	conflict: ': writes keep colliding',
	credentials: ": it refuses the app's credentials",
	down: ": it can't be reached",
	full: ': it is out of space',
	invalid: ": it returns values it can't use",
	key: ": they don't decrypt, as when instances hold different secrets",
	permission: ": it refuses the app's role",
	readonly: ': it only accepts reads',
	rejected: ': it refuses the request',
	schema: ': its tables are missing or out of date',
	timeout: ": it doesn't answer in time",
	unsubscribed: ': this instance stopped hearing the others until it restarts'
};

const verdict = (
	status: HealthStatus,
	message: string,
	observed?: Record<string, unknown>
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly AbsoluteHealthEvent[]) =>
	events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, 'time', 'times');

const reason = (events: readonly AbsoluteHealthEvent[]) => {
	const [first] = events;

	return first &&
		first.kind !== 'success' &&
		events.every((event) => event.kind === first.kind)
		? (REASONS[first.kind] ?? '')
		: '';
};

export const createAbsoluteHealthChecks = (
	options: AbsoluteHealthOptions = {}
) => {
	const now = options.now ?? Date.now;
	const createdAt = now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const excluded = new Set(options.exclude ?? []);
	const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

	const graced = (result: CheckResult) =>
		result.status !== 'pass' && now() - createdAt < graceMs
			? verdict('pass', `Starting: ${result.message}`, {
					...result.observed,
					wouldBe: result.status
				})
			: result;

	const checks: HealthCheckDefinition[] = [];
	const add = (
		name: AbsoluteHealthCheckName,
		description: Omit<HealthDescription, 'impact'> &
			Partial<Pick<HealthDescription, 'impact'>>,
		check: () => CheckResult | Promise<CheckResult>
	) => {
		if (excluded.has(name)) return;
		const audience =
			options.describe?.[name]?.audience ??
			description.audience ??
			'team';
		checks.push({
			describe: {
				impact: 'degraded',
				...(options.group &&
					audience === 'public' && { group: options.group }),
				...description,
				...options.describe?.[name],
				audience,
				source: SOURCE
			},
			kind: 'readiness',
			name,
			check: async () => graced(await check())
		});
	};

	/* Each part is judged by itself, so one that always fails can't hide behind
	 * the others. */
	const judge = (
		series: AbsoluteHealthSeries,
		words: CheckWords,
		settings: JudgeSettings = {}
	) => {
		const since = now() - windowMs;
		const tolerated = settings.share ?? 0;
		const events = absoluteHealthEvents(series).filter(
			(event) => event.at >= since
		);
		const byPart = Map.groupBy(events, (event) => event.key);
		const parts = [...byPart].map(([key, own]) => {
			const counts = absoluteCounts(series, key, since);

			return {
				counts,
				failures: own.filter((event) => !event.ok),
				key,
				row: failuresInRow(own),
				share: counts.failed / Math.max(1, counts.failed + counts.ok)
			};
		});
		const worst = parts.toSorted(
			(left, right) => right.row.length - left.row.length
		);
		const observed: PartObserved = {
			failing: parts
				.filter((part) => part.failures.length > 0)
				.map((part) => part.key),
			failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
			failuresInRow: worst[0]?.row.length ?? 0,
			successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
			windowMs
		};
		const stays = worst.find(({ row }) => {
			const last = row.at(LAST);

			return last !== undefined && LASTING.includes(last.kind);
		});
		if (stays)
			return verdict(
				'fail',
				`${words.failed}${reason(stays.row.slice(LAST))}`,
				observed
			);
		const [longest] = worst;
		if (longest && longest.row.length >= failAfter)
			return verdict(
				'fail',
				`${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
				observed
			);
		const message = (part: (typeof parts)[number]) =>
			`${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
		const broken = parts.find(
			({ counts, share }) =>
				counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE &&
				share >= BROKEN_SHARE
		);
		if (broken) return verdict('fail', message(broken), observed);
		// A quiet kind only counts in a row or as a broken share: anyone can
		// send one forged request.
		const some = parts.find(
			({ failures, share }) =>
				failures.some((event) => event.kind !== settings.quiet) &&
				share >= tolerated
		);
		if (some) return verdict('warn', message(some), observed);

		return verdict('pass', words.working, observed);
	};

	const part = (
		name: AbsoluteHealthCheckName,
		series: AbsoluteHealthSeries,
		description: Omit<HealthDescription, 'impact'> &
			Partial<Pick<HealthDescription, 'impact'>>,
		words: CheckWords,
		settings?: Pick<JudgeSettings, 'quiet'>
	) =>
		add(name, { impact: 'partial_outage', ...description }, () =>
			judge(series, words, settings)
		);

	part(
		'absolute_page_store',
		'pages',
		{
			summary:
				"The page store keeps failing, so pre-rendered pages stop reaching the other machines and a machine starting up can't catch up.",
			title: 'Pre-rendered page store'
		},
		{
			failed: 'The page store failed',
			working: 'The page store answers'
		}
	);
	part(
		'absolute_data_cache',
		'data_cache',
		{
			summary:
				"The data cache store keeps failing, so cached() values can't be shared or kept and revalidations may not reach every machine.",
			title: 'Data cache store'
		},
		{
			failed: 'The data cache store failed',
			working: 'The data cache store answers'
		}
	);
	part(
		'absolute_instance_bus',
		'bus',
		{
			summary:
				"The bus joining this app's instances keeps failing, so revalidations and live page updates stop reaching the other machines. A failed subscribe fails at once.",
			title: 'Instance bus'
		},
		{
			failed: 'The instance bus failed',
			working: 'The instance bus carries messages'
		}
	);
	part(
		'absolute_images',
		'images',
		{
			impact: 'degraded',
			summary:
				'Image optimization keeps failing (images are served unoptimized), or remote image hosts keep erroring.',
			title: 'Image optimization'
		},
		{
			failed: 'Optimizing images failed',
			working: 'Images optimize'
		}
	);
	part(
		'absolute_action_captures',
		'captures',
		{
			impact: 'degraded',
			summary:
				"Inline server actions' captured values keep failing to decrypt, as when instances hold different ABSOLUTE_SECRET values, so those actions fail.",
			title: 'Server action captures'
		},
		{
			failed: 'Decrypting server action captures failed',
			working: 'Server action captures decrypt'
		}
	);

	return checks;
};

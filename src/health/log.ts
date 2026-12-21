// HEADER

export type AbsoluteHealthSeries =
	| 'bus'
	| 'captures'
	| 'data_cache'
	| 'images'
	| 'pages';

export type AbsoluteFailureKind =
	| 'busy'
	| 'conflict'
	| 'credentials'
	| 'down'
	| 'error'
	| 'full'
	| 'invalid'
	| 'key'
	| 'permission'
	| 'readonly'
	| 'rejected'
	| 'schema'
	| 'timeout'
	| 'unsubscribed';

export type AbsoluteHealthEvent = {
	at: number;
	key: string;
	kind: AbsoluteFailureKind | 'success';
	ok: boolean;
};

export type AbsoluteHealthCounts = { failed: number; ok: number };

type AbsoluteHealthLog = {
	counts: Map<string, Map<number, AbsoluteHealthCounts>>;
	lastSuccess: Map<string, number>;
	series: Map<AbsoluteHealthSeries, AbsoluteHealthEvent[]>;
};

const MINUTE = 60_000;
const HTTP_STATUS_MIN = 100;
const HTTP_STATUS_LIMIT = 600;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const HTTP_GATEWAY_TIMEOUT = 504;
const RETENTION_MINUTES = 60;
const RETENTION_MS = RETENTION_MINUTES * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for('@absolutejs/absolute/health-log');

const isLog = (value: unknown): value is AbsoluteHealthLog =>
	value instanceof Object &&
	Reflect.get(value, 'series') instanceof Map &&
	Reflect.get(value, 'lastSuccess') instanceof Map;

const sharedLog = () => {
	const existing: unknown = Reflect.get(globalThis, STATE);
	if (isLog(existing)) return existing;
	const fresh: AbsoluteHealthLog = {
		counts: new Map(),
		lastSuccess: new Map(),
		series: new Map()
	};
	Reflect.set(globalThis, STATE, fresh);

	return fresh;
};

const log = sharedLog();

/* The part of a Map that capping needs. */
type Capped<Key> = {
	size: number;
	delete: (key: Key) => boolean;
	keys: () => Iterable<Key>;
};

const capped = <Key>(entries: Capped<Key>) => {
	for (const key of entries.keys()) {
		if (entries.size <= MAX_KEYS) return;
		entries.delete(key);
	}
};

const count = (
	name: string,
	added: Partial<AbsoluteHealthCounts>,
	when: number
) => {
	let minutes = log.counts.get(name);
	if (!minutes) {
		minutes = new Map();
		log.counts.set(name, minutes);
		capped(log.counts);
	}
	const minute = Math.floor(when / MINUTE) * MINUTE;
	let counts = minutes.get(minute);
	if (!counts) {
		counts = { failed: 0, ok: 0 };
		minutes.set(minute, counts);
		for (const kept of minutes.keys())
			if (kept < when - RETENTION_MS) minutes.delete(kept);
	}
	counts.failed += added.failed ?? 0;
	counts.ok += added.ok ?? 0;
};

const append = (series: AbsoluteHealthSeries, event: AbsoluteHealthEvent) => {
	const events = log.series.get(series) ?? [];
	events.push(event);
	if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
	log.series.set(series, events);
};

export const recordAbsoluteProblem = (
	series: AbsoluteHealthSeries,
	key: string,
	kind: AbsoluteFailureKind,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { failed: 1 }, when);
	log.lastSuccess.delete(name);
	append(series, { at: when, key, kind, ok: false });
};
/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordAbsoluteSuccess = (
	series: AbsoluteHealthSeries,
	key: string,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { ok: 1 }, when);
	const last = log.lastSuccess.get(name);
	if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
	log.lastSuccess.set(name, when);
	capped(log.lastSuccess);
	append(series, { at: when, key, kind: 'success', ok: true });
};

const read = (value: unknown, name: string) => {
	const found: unknown =
		value instanceof Object ? Reflect.get(value, name) : undefined;

	return found;
};

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
	const chain: unknown[] = [];
	for (
		let link = error;
		link instanceof Object &&
		chain.length < MAX_CAUSES &&
		!chain.includes(link);
		link = read(link, 'cause')
	)
		chain.push(link);

	return chain;
};

const statusOf = (error: unknown) => {
	for (const name of ['status', 'statusCode', 'httpStatus']) {
		const value = Number(read(error, name));
		if (
			Number.isInteger(value) &&
			value >= HTTP_STATUS_MIN &&
			value < HTTP_STATUS_LIMIT
		)
			return value;
	}
	const nested = Number(read(read(error, 'response'), 'status'));

	return Number.isInteger(nested) ? nested : Number.NaN;
};

/* Postgres reports a five-character SQLSTATE: in `code` (node-postgres,
 * postgres.js) or `errno` (Bun's SQL). */
const sqlStateOf = (error: unknown) =>
	[read(error, 'code'), read(error, 'errno')].find(
		(value): value is string =>
			typeof value === 'string' && /^[0-9A-Z]{5}$/u.test(value)
	);

const SQL_STATES: ReadonlyArray<[RegExp, AbsoluteFailureKind]> = [
	[/^42P01$|^42703$|^42883$/u, 'schema'],
	// Class 28: the database refused the login (wrong password, no such role).
	[/^28/u, 'credentials'],
	[/^42501$/u, 'permission'],
	[/^25006$/u, 'readonly'],
	[/^57014$/u, 'timeout'],
	[/^53100$/u, 'full'],
	[/^53/u, 'busy'],
	[/^08|^57P0[123]$/u, 'down'],
	[/^40001$|^40P01$/u, 'conflict']
];

const kindOf = (error: unknown) => {
	const state = sqlStateOf(error);
	const known = state && SQL_STATES.find(([pattern]) => pattern.test(state));
	if (known) return known[1];
	const text = [
		read(error, 'name'),
		read(error, 'code'),
		read(error, 'message')
	]
		.filter((part) => typeof part === 'string')
		.join(' ');
	const status = statusOf(error);
	if (
		/TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
		status === HTTP_REQUEST_TIMEOUT ||
		status === HTTP_GATEWAY_TIMEOUT
	)
		return 'timeout';
	if (
		(status >= HTTP_SERVER_ERROR && status < HTTP_STATUS_LIMIT) ||
		/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|Connection terminated|connection closed/iu.test(
			text
		)
	)
		return 'down';
	if (
		status === HTTP_UNAUTHORIZED ||
		status === HTTP_FORBIDDEN ||
		/unauthori[sz]ed|forbidden|invalid api key|password authentication failed|AUTHENTICATIONFAILED/iu.test(
			text
		)
	)
		return 'credentials';
	if (status === HTTP_TOO_MANY_REQUESTS) return 'busy';
	if (status >= HTTP_BAD_REQUEST && status < HTTP_SERVER_ERROR)
		return 'rejected';
	if (/SyntaxError|\binvalid\b[^.]*\bresponse\b/iu.test(text))
		return 'invalid';

	return 'error';
};

export const absoluteCounts = (
	series: AbsoluteHealthSeries,
	key: string,
	since: number
) => {
	const total: AbsoluteHealthCounts = { failed: 0, ok: 0 };
	for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
		if (minute + MINUTE <= since) continue;
		total.failed += counts.failed;
		total.ok += counts.ok;
	}

	return total;
};
/** The first cause that says more than "it failed". */
export const absoluteFailureKind = (error: unknown) =>
	causesOf(error)
		.map(kindOf)
		.find((kind) => kind !== 'error') ?? 'error';
export const absoluteHealthEvents = (series: AbsoluteHealthSeries) => {
	const oldest = Date.now() - RETENTION_MS;

	return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};
/** Forget everything recorded, for tests. */
export const clearAbsoluteHealthLog = () => {
	log.counts.clear();
	log.lastSuccess.clear();
	log.series.clear();
};
export const recordAbsoluteFailure = (
	series: AbsoluteHealthSeries,
	key: string,
	error: unknown
) => recordAbsoluteProblem(series, key, absoluteFailureKind(error));

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
	value instanceof Object && typeof Reflect.get(value, 'then') === 'function';

/* Kinds that say the dependency itself is unreachable, refusing the app or
 * out of capacity, as opposed to answering "no". */
const INFRASTRUCTURE: ReadonlySet<AbsoluteFailureKind> = new Set([
	'busy',
	'credentials',
	'down',
	'full',
	'permission',
	'readonly',
	'schema',
	'timeout'
]);

export type AbsoluteWatchOptions = {
	/** Prefix for each method's key, such as "mandate-store.". */
	prefix?: string;
	/** Errors that are decisions or someone else's fault, not this
	 *  dependency's: neither a success nor a failure is recorded. */
	skip?: (error: unknown) => boolean;
	/** Record a failure only when it says the dependency is unreachable,
	 *  refusing the app or out of capacity. For dependencies whose ordinary
	 *  "no" is a thrown error: consent, passkey verification, a mandate's
	 *  signature check. */
	infrastructureOnly?: boolean | readonly string[];
};

const recordOutcome = (
	series: AbsoluteHealthSeries,
	key: string,
	method: string,
	error: unknown,
	options: AbsoluteWatchOptions
) => {
	if (options.skip?.(error)) return;
	const kind = absoluteFailureKind(error);
	const answersWithErrors = Array.isArray(options.infrastructureOnly)
		? options.infrastructureOnly.includes(method)
		: options.infrastructureOnly === true;
	if (answersWithErrors && !INFRASTRUCTURE.has(kind)) {
		// It answered: a refusal is the dependency working.
		recordAbsoluteSuccess(series, key);

		return;
	}
	recordAbsoluteProblem(series, key, kind);
};

/** Run one call to a dependency and record it: a thrown error by its kind,
 *  a value `accept` refuses as "invalid", anything else as a success. */
export const recordAbsoluteCall = async <Result>(
	series: AbsoluteHealthSeries,
	key: string,
	call: () => Promise<Result> | Result,
	accept: (result: Result) => boolean = () => true,
	skip?: (error: unknown) => boolean
) => {
	let result: Result;
	try {
		result = await call();
	} catch (error) {
		if (!skip?.(error)) recordAbsoluteFailure(series, key, error);
		throw error;
	}
	if (accept(result)) recordAbsoluteSuccess(series, key);
	else recordAbsoluteProblem(series, key, 'invalid');

	return result;
};
/**
 * Record every method call on a dependency in a series, keyed by the method.
 * Methods run on the object itself; wrapping twice records once.
 */
export const watchAbsoluteCalls = <Target extends object>(
	series: AbsoluteHealthSeries,
	target: Target,
	options: AbsoluteWatchOptions = {}
) => {
	const prefix = options.prefix ?? '';
	const marker = Symbol.for(
		`@absolutejs/absolute/watched/${series}/${prefix}`
	);
	if (Reflect.get(target, marker) === true) return target;
	/* The proxy stands on an empty object that inherits from the dependency,
	 * not on the dependency itself: a frozen store's methods are
	 * non-configurable, and a proxy must return those exactly as they are. */
	const stand: Target = Object.create(target);

	return new Proxy(stand, {
		get: (_stand, property) => {
			if (property === marker) return true;
			const object = target;
			const value: unknown = Reflect.get(object, property, object);
			if (typeof value !== 'function' || typeof property !== 'string')
				return value;
			const key = `${prefix}${property}`;

			return (...args: unknown[]) => {
				let result: unknown;
				try {
					result = Reflect.apply(value, object, args);
				} catch (error) {
					recordOutcome(series, key, property, error, options);
					throw error;
				}
				if (!isThenable(result)) {
					recordAbsoluteSuccess(series, key);

					return result;
				}

				return Promise.resolve(result).then(
					(resolved) => {
						recordAbsoluteSuccess(series, key);

						return resolved;
					},
					(error: unknown) => {
						recordOutcome(series, key, property, error, options);
						throw error;
					}
				);
			};
		}
	});
};

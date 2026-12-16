/* Messages between the workers of a clustered server (`cluster` in the
 * config, docs/CLUSTERING.md).
 *
 * Each worker is its own process with its own memory, so anything kept
 * in memory and changed by a request — a cached value cleared by
 * `revalidateTag`, a live page waiting for that tag — would change only
 * in the worker that happened to take the request. `absolute start`
 * spawns the workers with an IPC channel and passes every message a
 * worker sends to all the others (cli/scripts/start.ts); this is the
 * worker's side of it.
 *
 * A server that is not clustered has no channel, and publishing is then
 * a no-op: there is no other worker to tell. */

const WORKER_BUS_MARK = 'absolutejs:worker-bus';
const LISTENERS_KEY = Symbol.for('absolutejs.workerBusListeners');

/** One message, as it travels between workers. */
export type WorkerBusMessage = {
	channel: string;
	mark: typeof WORKER_BUS_MARK;
	payload: unknown;
};

type Listener = (payload: unknown) => void;

/** Whether `value` is a worker-bus message; the parent process relays
 *  only those. */
export const isWorkerBusMessage = (value: unknown): value is WorkerBusMessage =>
	typeof value === 'object' &&
	value !== null &&
	Reflect.get(value, 'mark') === WORKER_BUS_MARK &&
	typeof Reflect.get(value, 'channel') === 'string';

const isListenerMap = (value: unknown): value is Map<string, Set<Listener>> =>
	value instanceof Map;

/* One `message` handler per process, however many module copies (a
 * server-entry reload in dev re-evaluates modules) subscribe. */
const listeners = () => {
	const existing: unknown = Reflect.get(globalThis, LISTENERS_KEY);
	if (isListenerMap(existing)) return existing;
	const created = new Map<string, Set<Listener>>();
	Reflect.set(globalThis, LISTENERS_KEY, created);
	process.on('message', (message: unknown) => {
		if (!isWorkerBusMessage(message)) return;
		created
			.get(message.channel)
			?.forEach((listener) => listener(message.payload));
	});

	return created;
};

/** Whether this process is one of several workers that can hear each
 *  other. */
export const inWorkerCluster = () =>
	typeof process.send === 'function' &&
	Number(process.env.ABSOLUTE_CLUSTER_WORKERS ?? '1') > 1;
/** Hears what the other workers publish on `channel`. Returns a function
 *  that stops listening. */
export const onWorkerMessage = (channel: string, listener: Listener) => {
	if (!inWorkerCluster()) return () => undefined;
	const map = listeners();
	const set = map.get(channel) ?? new Set<Listener>();
	set.add(listener);
	map.set(channel, set);

	return () => {
		set.delete(listener);
	};
};
/** Tells the other workers; this one is not told. */
export const publishToWorkers = (channel: string, payload: unknown) => {
	if (!inWorkerCluster()) return;
	const message: WorkerBusMessage = {
		channel,
		mark: WORKER_BUS_MARK,
		payload
	};
	process.send?.(message);
};

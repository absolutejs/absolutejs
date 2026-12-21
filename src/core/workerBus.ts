/* Messages between instances of one app: the workers of a clustered
 * server, and the machines it runs on.
 *
 * Each instance has its own memory, so anything kept in memory and
 * changed by a request — a cached value cleared by `revalidateTag`, a live
 * page waiting for that tag — would change only in the instance that took
 * the request.
 *
 * - The workers of a clustered server hear each other without any setup:
 *   `absolute start` spawns them with an IPC channel and passes every
 *   message a worker sends to the others (cli/scripts/start.ts).
 * - Machines are joined by a channel bus the app already has, given to
 *   `connectInstanceBus`: `createPostgresChannelBus` from
 *   `@absolutejs/sync-bus-pg` (Postgres LISTEN/NOTIFY) or any
 *   `{ publish, subscribe }`. Every worker on every machine subscribes,
 *   so with a bus the IPC relay is not used.
 *
 * With neither, publishing is a no-op: there is no other instance. */

import { randomUUID } from 'node:crypto';
import {
	recordAbsoluteFailure,
	recordAbsoluteProblem,
	recordAbsoluteSuccess
} from '../health/log';

const WORKER_BUS_MARK = 'absolutejs:worker-bus';
const STATE_KEY = Symbol.for('absolutejs.instanceBus');

/** One message, as it travels between instances. */
export type WorkerBusMessage = {
	channel: string;
	mark: typeof WORKER_BUS_MARK;
	origin: string;
	payload: unknown;
};

/** A channel every instance publishes to and hears from: a
 *  `ChannelBus` from `@absolutejs/sync-bus-pg` or
 *  `@absolutejs/sync-redis`, or anything shaped the same. */
export type InstanceBus = {
	publish: (message: WorkerBusMessage) => unknown;
	subscribe: (onMessage: (message: unknown) => void) => unknown;
};

type Listener = (payload: unknown) => void;

type BusState = {
	bus: InstanceBus | undefined;
	ipcInstalled: boolean;
	listeners: Map<string, Set<Listener>>;
	origin: string;
};

/** Whether `value` is an instance-bus message; the parent process relays
 *  only those. */
export const isWorkerBusMessage = (value: unknown): value is WorkerBusMessage =>
	typeof value === 'object' &&
	value !== null &&
	Reflect.get(value, 'mark') === WORKER_BUS_MARK &&
	typeof Reflect.get(value, 'channel') === 'string' &&
	typeof Reflect.get(value, 'origin') === 'string';

const isState = (value: unknown): value is BusState =>
	typeof value === 'object' &&
	value !== null &&
	Reflect.get(value, 'listeners') instanceof Map;

/* One state per process, however many module copies (a server-entry
 * reload in dev re-evaluates modules) use it. */
const busState = () => {
	const existing: unknown = Reflect.get(globalThis, STATE_KEY);
	if (isState(existing)) return existing;
	const created: BusState = {
		bus: undefined,
		ipcInstalled: false,
		listeners: new Map(),
		origin: randomUUID()
	};
	Reflect.set(globalThis, STATE_KEY, created);

	return created;
};

const deliver = (state: BusState, message: unknown) => {
	if (!isWorkerBusMessage(message) || message.origin === state.origin) return;
	state.listeners
		.get(message.channel)
		?.forEach((listener) => listener(message.payload));
};

const installIpc = (state: BusState) => {
	if (state.ipcInstalled || typeof process.send !== 'function') return;
	state.ipcInstalled = true;
	process.on('message', (message: unknown) => deliver(state, message));
};

/** Joins this instance to the others over `bus`, so revalidations reach
 *  every machine: cached values carrying the tag are dropped everywhere,
 *  and live pages refresh whichever machine holds their stream.
 *
 *      import { createPostgresChannelBus } from '@absolutejs/sync-bus-pg';
 *
 *      connectInstanceBus(createPostgresChannelBus({ channel: 'absolutejs', sql }));
 *
 *  Every instance calls it with the same channel. Pass `undefined` to
 *  leave. */
export const connectInstanceBus = (bus: InstanceBus | undefined) => {
	const state = busState();
	state.bus = bus;
	if (!bus) return;
	void Promise.resolve(
		bus.subscribe((message) => {
			if (state.bus === bus) deliver(state, message);
		})
	).then(
		() => recordAbsoluteSuccess('bus', 'subscribe'),
		(error: unknown) => {
			// This instance hears nothing from the others until it restarts.
			recordAbsoluteProblem('bus', 'subscribe', 'unsubscribed');
			console.error(
				'[absolutejs] the instance bus could not subscribe:',
				error
			);
		}
	);
};
/** Whether a bus joins this instance to other machines. */
export const instanceBusConnected = () => busState().bus !== undefined;
/** Whether this process is one of several workers that can hear each
 *  other. */
export const inWorkerCluster = () =>
	typeof process.send === 'function' &&
	Number(process.env.ABSOLUTE_CLUSTER_WORKERS ?? '1') > 1;
/** Hears what the other instances publish on `channel`. Returns a
 *  function that stops listening. */
export const onWorkerMessage = (channel: string, listener: Listener) => {
	const state = busState();
	installIpc(state);
	const set = state.listeners.get(channel) ?? new Set<Listener>();
	set.add(listener);
	state.listeners.set(channel, set);

	return () => {
		set.delete(listener);
	};
};
/** Tells the other instances; this one is not told. */
export const publishToWorkers = (channel: string, payload: unknown) => {
	const state = busState();
	const message: WorkerBusMessage = {
		channel,
		mark: WORKER_BUS_MARK,
		origin: state.origin,
		payload
	};
	if (state.bus) {
		void Promise.resolve(state.bus.publish(message)).then(
			() => recordAbsoluteSuccess('bus', 'publish'),
			(error: unknown) => {
				recordAbsoluteFailure('bus', 'publish', error);
				console.error(
					'[absolutejs] the instance bus could not publish:',
					error
				);
			}
		);

		return;
	}
	if (inWorkerCluster()) process.send?.(message);
};

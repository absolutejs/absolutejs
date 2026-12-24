/* The dev server child exits when the process that started it is gone.
 *
 * Whoever started it — `absolute dev`, the workspace runner, or a test
 * helper spawning `serverBootstrap` directly — can be killed without running
 * any cleanup (SIGKILL, the OOM killer, a task runner hard-stopping it). The
 * child is then reparented, keeps the dev port and the build-directory lock,
 * and serves stale code until someone finds it by hand. Only the child can
 * notice, so it polls its own parent id: a change means the parent died.
 *
 * This used to live only in a preload `absolute dev` passes to the child, so
 * a child started any other way had no watchdog; one started by a test helper
 * outlived its parent by half an hour holding `example/build`'s lock. It now
 * runs from the bootstrap itself, so every way of starting the child has it.
 *
 * Installed once per process: under `bun --hot` the bootstrap is evaluated
 * again on every reload, and each evaluation would otherwise add a timer. */

import { unrefTimer } from '../utils/unrefTimer';

const WATCHDOG_KEY = Symbol.for('absolutejs.dev.parentWatchdog');
const DEFAULT_INTERVAL_MS = 1_000;

type ParentWatchdogOptions = {
	intervalMs?: number;
	onParentGone?: (initialParentPid: number) => void;
	readParentPid?: () => number;
};

const exitForMissingParent = (initialParentPid: number) => {
	console.error(
		`[absolute] the process that started this dev server (pid ${initialParentPid}) is gone; shutting down so the port and the build lock are not held by an orphaned server`
	);
	process.exit(0);
};

export const installParentWatchdog = () => {
	if (Reflect.get(globalThis, WATCHDOG_KEY) === true) return;
	Reflect.set(globalThis, WATCHDOG_KEY, true);
	watchParentProcess();
};
export const watchParentProcess = ({
	intervalMs = DEFAULT_INTERVAL_MS,
	onParentGone = exitForMissingParent,
	readParentPid = () => process.ppid
}: ParentWatchdogOptions = {}) => {
	const initialParentPid = readParentPid();
	const timer = setInterval(() => {
		if (readParentPid() === initialParentPid) return;
		clearInterval(timer);
		onParentGone(initialParentPid);
	}, intervalMs);
	// The watchdog alone must never keep the process alive.
	unrefTimer(timer);

	return () => clearInterval(timer);
};

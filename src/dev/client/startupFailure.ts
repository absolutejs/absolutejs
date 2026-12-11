/* A page whose own code threw while it started (a module that throws as it
 * loads, before the framework mounted anything) has nothing for a hot
 * update to patch: React's Fast Refresh, for one, refreshes a root that was
 * never made. Such a page reloads on the next code update instead, so the
 * fix shows without anyone reloading by hand (Studio, 2026-11-29).
 *
 * Only errors from the page's own origin count: a third-party script that
 * fails as the page loads must not turn every hot update into a reload. */

type StartupTarget = Pick<
	Window,
	'addEventListener' | 'removeEventListener'
> & {
	document: { readyState: DocumentReadyState };
	location: { origin: string };
};

/* The updates that carry new code; a stylesheet can't fix a script. */
export const CODE_UPDATES = new Set([
	'angular:component-update',
	'angular:rebootstrap',
	'html-update',
	'htmx-update',
	'island-update',
	'module-update',
	'react-update',
	'script-update',
	'server-entry-reloaded',
	'svelte-update',
	'vue-update'
]);

const fromOrigin = (filename: string, origin: string) => {
	try {
		return new URL(filename, origin).origin === origin && filename !== '';
	} catch {
		return false;
	}
};

export const watchStartup = (target: StartupTarget) => {
	let failed = false;
	/* Loaded after the page finished starting: nothing to watch. */
	if (target.document.readyState === 'complete') return () => failed;
	const onError = (event: Event) => {
		const filename: unknown = Reflect.get(event, 'filename');
		if (
			typeof filename === 'string' &&
			fromOrigin(filename, target.location.origin)
		)
			failed = true;
	};
	target.addEventListener('error', onError);
	target.addEventListener(
		'load',
		() => target.removeEventListener('error', onError),
		{ once: true }
	);

	return () => failed;
};

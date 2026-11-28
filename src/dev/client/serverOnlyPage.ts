import { withClientBasePath } from './basePath';

/* A page rendered with `client: 'none'` (core/serverOnlyPageHmr.ts): the
 * server marks it, because nothing on it hydrates. An update to its
 * framework's code has no mounted app to apply to, and the framework's
 * own handler would either do nothing (Angular's surgical path listens
 * from code this page never loaded) or mount the page in the browser
 * (Svelte's remount), turning it into a page that hydrates. So it is
 * reloaded, once the server renders the new code: Svelte, Vue and Angular
 * edits reach the browser first and rebuild the server bundle on a
 * debounce after, so an immediate reload got the old page. The dev
 * server's `/hmr-status` says which of those rebuilds are pending. A
 * CSS-only update still
 * goes to the handler, which swaps the stylesheet in place; island
 * updates are not page updates and keep their own path. */

const SERVER_ONLY_PAGE_GLOBAL = '__ABSOLUTE_SERVER_ONLY_PAGE__';

const PAGE_UPDATE_FRAMEWORKS: Record<string, string> = {
	'angular:component-update': 'angular',
	'angular:rebootstrap': 'angular',
	'react-update': 'react',
	'svelte-update': 'svelte',
	'vue-update': 'vue'
};

type PageUpdateMessage = {
	data?: unknown;
	type: string;
};

const isCssOnly = (data: unknown) =>
	typeof data === 'object' &&
	data !== null &&
	Reflect.get(data, 'updateType') === 'css-only';

/** Whether `message` updates the code of this server-only page, which a
 *  reload is the way to show. */
export const reloadsServerOnlyPage = (message: PageUpdateMessage) =>
	Reflect.get(window, SERVER_ONLY_PAGE_GLOBAL) === true &&
	PAGE_UPDATE_FRAMEWORKS[message.type] ===
		Reflect.get(window, '__HMR_FRAMEWORK__') &&
	!isCssOnly(message.data);

const STATUS_POLL_MS = 150;
const STATUS_POLL_LIMIT = 100;

const pendingRebuildsFor = async (framework: unknown) => {
	try {
		const response = await fetch(withClientBasePath('/hmr-status'), {
			cache: 'no-store'
		});
		const status: unknown = await response.json();
		if (typeof status !== 'object' || status === null) return false;
		const pending: unknown = Reflect.get(status, 'pendingBundleRebuilds');
		const rebuilding = Reflect.get(status, 'isRebuilding') === true;

		return (
			rebuilding ||
			(Array.isArray(pending) && pending.includes(framework))
		);
	} catch {
		return false;
	}
};

/** Reloads the page once the server would render the new code: when no
 *  server-bundle rebuild for its framework is pending, or after about 15
 *  seconds if one never finishes. */
export const reloadServerOnlyPage = async () => {
	const framework = Reflect.get(window, '__HMR_FRAMEWORK__');
	for (let poll = 0; poll < STATUS_POLL_LIMIT; poll += 1) {
		// eslint-disable-next-line no-await-in-loop -- one status at a time
		if (!(await pendingRebuildsFor(framework))) break;
		// eslint-disable-next-line no-await-in-loop -- waiting between polls
		await new Promise((resolve) => setTimeout(resolve, STATUS_POLL_MS));
	}
	window.location.reload();
};

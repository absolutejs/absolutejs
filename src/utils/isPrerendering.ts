import { getAbsoluteRequestStore } from '../core/requestContext';
import { isPrerenderProcess } from '../core/prerenderProcess';

const BYPASS_TOKEN_KEY = Symbol.for('absolutejs.prerenderBypassToken');
const BYPASS_HEADER = 'X-Absolute-Prerender-Bypass';
const SHELL_HEADER = 'X-Absolute-Partial-Shell';

/* The running server's own re-capture of a page (an ISR re-render or
 * `revalidatePath`), made over loopback with the per-process token, which
 * a visitor cannot send. */
const isSignedCapture = (request: Request) => {
	const token: unknown = Reflect.get(globalThis, BYPASS_TOKEN_KEY);

	return (
		request.headers.get(SHELL_HEADER) === '1' &&
		typeof token === 'string' &&
		request.headers.get(BYPASS_HEADER) === token
	);
};

/** True while a page is being pre-rendered: in the temporary server
 *  build/start/compile run to render pages, and, in the running server, for
 *  its own request re-capturing a page. Guard background workers and
 *  irreversible startup effects with it.
 *
 *  A guard calls it to let the pre-renderer through:
 *  `beforeHandle: ({ cookie }) => isPrerendering() || cookie.session ? undefined : redirect('/login')`.
 *  Asking it while a page is captured marks that page guarded: visitors are
 *  then sent the stored page only after the route's guards let them
 *  through (docs/PARTIAL_PRERENDERING_PLAN.md, "Guards"). */
export const isPrerendering = () => {
	const store = getAbsoluteRequestStore();
	const capture =
		isPrerenderProcess() ||
		(store !== undefined && isSignedCapture(store.request));
	if (capture && store) store.prerenderGuarded = true;

	return capture;
};

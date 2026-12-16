/* A page that decides while it renders to answer with something else: a
 * 404, or a redirect. `load` says so by throwing `NotFound` or returning
 * a redirect; a page rendered on the server with its own async components
 * (a converted Next.js route, `client = 'none'`) can only throw from
 * inside the render. An error carrying `[PAGE_SIGNAL]`
 * (utils/pageSignalKey.ts), or Elysia's `NotFound`, thrown before the
 * first byte is sent, is that answer and not a render error. After the
 * first byte the status is already sent, and it is reported as any other
 * streaming error. */

import { NotFound } from 'elysia';
import { PAGE_SIGNAL, type PageSignal } from '../utils/pageSignalKey';

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

const isPageSignal = (value: unknown): value is PageSignal => {
	if (typeof value !== 'object' || value === null) return false;
	const kind = Reflect.get(value, 'kind');
	if (kind === 'not-found') return true;
	const location = Reflect.get(value, 'location');
	const status = Reflect.get(value, 'status');

	return (
		kind === 'redirect' &&
		typeof location === 'string' &&
		typeof status === 'number' &&
		REDIRECT_STATUSES.includes(status)
	);
};

/** For a page handler's `catch`: a redirect thrown while the page
 *  rendered answers as one; a not-found is thrown on as Elysia's
 *  `NotFound`, which renders the route's not-found page (file routes) or
 *  the app's. Anything else is the handler's to report. */
export const answerPageSignal = (error: unknown) => {
	const signal = pageSignalOf(error);
	if (!signal) return undefined;
	if (signal.kind === 'not-found')
		throw error instanceof NotFound ? error : new NotFound();

	return new Response(null, {
		headers: { location: signal.location },
		status: signal.status
	});
};

/** The answer an error thrown from a page's render stands for, if any. */
export const pageSignalOf = (error: unknown) => {
	if (error instanceof NotFound) {
		const signal: PageSignal = { kind: 'not-found' };

		return signal;
	}
	if (typeof error !== 'object' || error === null) return undefined;
	const signal: unknown = Reflect.get(error, PAGE_SIGNAL);

	return isPageSignal(signal) ? signal : undefined;
};

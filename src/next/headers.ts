/* `next/headers` for a converted app: `headers()` and `cookies()` read
 * the request being served (they work in a route's `load`, its
 * `metadata`, and a route handler). */

import { getCurrentAbsoluteRequest } from '../core/requestContext';

const current = () => {
	const request = getCurrentAbsoluteRequest();
	if (!request)
		throw new Error(
			'next/headers: headers() and cookies() only work while a request is being served.'
		);

	return request;
};

export const cookies = async () => {
	const { NextRequest } = await import('./server');

	return new NextRequest(current()).cookies;
};
export const draftMode = async () => ({
	isEnabled: false,
	disable: () => undefined,
	enable: () => undefined
});
export const headers = async () => current().headers;

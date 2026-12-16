/* The parts of Node's request and response that Next.js code reaches for,
 * over a Fetch request and Elysia's `set`.
 *
 * Next hands `getServerSideProps` and API routes Node's IncomingMessage and
 * ServerResponse, extended with `query`, `cookies`, `body`, `status()`,
 * `json()`, `send()` and `redirect()`. Real code uses a small slice of
 * them: headers, cookies, method, url, query, body, status and the
 * senders. That slice is what is here; anything else is undefined, which
 * the code's own TypeScript (typed against Next) won't flag, so the
 * migration report names API routes as needing a run-through. */

import { Readable } from 'node:stream';
import type { Context } from 'elysia';

export type NextQuery = Record<string, string | string[]>;

const decodeCookie = (raw: string) => {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
};

const parseCookies = (header: string | null) => {
	const cookies: Record<string, string> = {};
	for (const part of (header ?? '').split(';')) {
		const index = part.indexOf('=');
		if (index <= 0) continue;
		const name = part.slice(0, index).trim();
		cookies[name] = decodeCookie(part.slice(index + 1).trim());
	}

	return cookies;
};

const headerRecord = (headers: Headers) => {
	const record: Record<string, string> = {};
	headers.forEach((value, name) => {
		record[name.toLowerCase()] = value;
	});

	return record;
};

/** Next's `res` for an API route: the part of ServerResponse Next code uses. */
export type NextApiResponseShim = {
	end: (body?: string | Uint8Array) => NextApiResponseShim;
	getHeader: (name: string) => string | undefined;
	readonly headersSent: boolean;
	json: (value: unknown) => NextApiResponseShim;
	redirect: (
		statusOrUrl: number | string,
		maybeUrl?: string
	) => NextApiResponseShim;
	removeHeader: (name: string) => void;
	send: (body: unknown) => NextApiResponseShim;
	setHeader: (
		name: string,
		value: string | number | readonly string[]
	) => NextApiResponseShim;
	status: (code: number) => NextApiResponseShim;
	statusCode: number;
	write: (chunk: string) => boolean;
	writeHead: (
		code: number,
		values?: Record<string, string>
	) => NextApiResponseShim;
};

/** Next's `req`: method, url (path and query), headers (lower-cased), cookies, query, body. */
export const createNextApiResponse = () => {
	const headers = new Headers();
	let status = 200;
	let finish: (response: Response) => void = () => undefined;
	const done = new Promise<Response>((resolve) => {
		finish = resolve;
	});
	let sent = false;
	// What `write` buffered; `end` sends it ahead of its own body.
	const written: string[] = [];
	const end = (body?: string | Uint8Array | ArrayBuffer | null) => {
		if (sent) return;
		sent = true;
		if (typeof body === 'string' || body === undefined || body === null) {
			const text = written.join('') + (body ?? '');
			finish(
				new Response(text === '' ? null : text, { headers, status })
			);

			return;
		}
		// A copy on its own ArrayBuffer, which is what Response takes.
		finish(
			new Response(
				Uint8Array.from(
					body instanceof ArrayBuffer ? new Uint8Array(body) : body
				),
				{ headers, status }
			)
		);
	};
	const res: NextApiResponseShim = {
		end(body?: string | Uint8Array) {
			end(body ?? null);

			return res;
		},
		getHeader: (name: string) => headers.get(name) ?? undefined,
		get headersSent() {
			return sent;
		},
		json(value: unknown) {
			if (!headers.has('content-type'))
				headers.set('content-type', 'application/json; charset=utf-8');
			end(JSON.stringify(value));

			return res;
		},
		redirect(statusOrUrl: number | string, maybeUrl?: string) {
			const url =
				typeof statusOrUrl === 'string'
					? statusOrUrl
					: (maybeUrl ?? '/');
			status = typeof statusOrUrl === 'number' ? statusOrUrl : 307;
			headers.set('location', url);
			end(null);

			return res;
		},
		removeHeader: (name: string) => {
			headers.delete(name);
		},
		send(body: unknown) {
			if (body === undefined || body === null) end(null);
			else if (typeof body === 'string') {
				if (!headers.has('content-type'))
					headers.set('content-type', 'text/html; charset=utf-8');
				end(body);
			} else if (
				body instanceof Uint8Array ||
				body instanceof ArrayBuffer
			)
				end(body);
			else res.json(body);

			return res;
		},
		setHeader(name: string, value: string | number | readonly string[]) {
			if (Array.isArray(value)) {
				headers.delete(name);
				for (const item of value) headers.append(name, String(item));
			} else headers.set(name, String(value));

			return res;
		},
		status(code: number) {
			status = code;

			return res;
		},
		get statusCode() {
			return status;
		},
		set statusCode(code: number) {
			status = code;
		},
		write(chunk: string) {
			written.push(chunk);

			return true;
		},
		writeHead(code: number, values?: Record<string, string>) {
			status = code;
			for (const [name, value] of Object.entries(values ?? {}))
				headers.set(name, value);

			return res;
		}
	};

	return { done, res, isSent: () => sent };
};
export const createNextRequest = (
	request: Request,
	query: NextQuery,
	body?: unknown
) => {
	const url = new URL(request.url);
	// A readable stream that has already ended, as Next's IncomingMessage
	// is once its body parser has read the body into `req.body`. Libraries
	// tell a Node request from a Fetch one by that (graphql-yoga and the
	// rest of whatwg-node look for `read`), and on a plain object they
	// called `req.headers.get()` and threw.
	const stream = Readable.from([]);

	return Object.assign(stream, {
		body,
		cookies: parseCookies(request.headers.get('cookie')),
		headers: headerRecord(request.headers),
		method: request.method,
		query,
		url: `${url.pathname}${url.search}`
	});
};
export const createNextResponse = (set: Context['set']) => {
	const { headers } = set;

	return {
		getHeader: (name: string) => headers[name.toLowerCase()],
		removeHeader: (name: string) => {
			Reflect.deleteProperty(headers, name.toLowerCase());
		},
		setHeader(name: string, value: string | number | readonly string[]) {
			headers[name.toLowerCase()] = Array.isArray(value)
				? value.join(', ')
				: String(value);

			return this;
		},
		get statusCode() {
			return typeof set.status === 'number' ? set.status : 200;
		},
		set statusCode(code: number) {
			set.status = code;
		}
	};
};

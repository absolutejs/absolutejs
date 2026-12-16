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

import { EventEmitter } from 'node:events';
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
	end: (body?: string | Uint8Array | ArrayBuffer) => NextApiResponseShim;
	getHeader: (name: string) => string | string[] | undefined;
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
	write: (chunk: string | Uint8Array) => boolean;
	writeHead: (
		code: number,
		reasonOrHeaders?: string | HeaderValues,
		maybeHeaders?: HeaderValues
	) => NextApiResponseShim;
} & ResponseEvents;

type HeaderValues = Record<string, string | number | readonly string[]>;
type Listener = (...args: unknown[]) => void;
/* ServerResponse is an EventEmitter, and libraries that write a response
 * themselves (graphql-yoga, through whatwg-node) wait on its events. */
type ResponseEvents = {
	emit: (event: string, ...args: unknown[]) => boolean;
	off: (event: string, listener: Listener) => NextApiResponseShim;
	on: (event: string, listener: Listener) => NextApiResponseShim;
	once: (event: string, listener: Listener) => NextApiResponseShim;
	removeListener: (event: string, listener: Listener) => NextApiResponseShim;
};

const encoder = new TextEncoder();
const bytesOf = (chunk: string | Uint8Array | ArrayBuffer) => {
	if (typeof chunk === 'string') return encoder.encode(chunk);

	return chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;
};
const concatBytes = (chunks: Uint8Array[]) => {
	const joined = new Uint8Array(
		chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
	);
	chunks.reduce((offset, chunk) => {
		joined.set(chunk, offset);

		return offset + chunk.byteLength;
	}, 0);

	return joined;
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
	const events = new EventEmitter();
	// What `write` buffered; `end` sends it ahead of its own body.
	const written: Uint8Array[] = [];
	const end = (body?: string | Uint8Array | ArrayBuffer | null) => {
		if (sent) return;
		sent = true;
		if (body !== undefined && body !== null) written.push(bytesOf(body));
		const bytes = concatBytes(written);
		finish(
			new Response(bytes.byteLength === 0 ? null : bytes, {
				headers,
				status
			})
		);
		events.emit('finish');
		events.emit('close');
	};
	const setValues = (values: HeaderValues) => {
		for (const [name, value] of Object.entries(values))
			if (Array.isArray(value)) {
				headers.delete(name);
				for (const item of value) headers.append(name, String(item));
			} else headers.set(name, String(value));
	};
	// `json`, `send` and `redirect` end through `res.end`, as Next's do, so
	// middleware that replaces `res.end` (a session committing its cookie)
	// sees every response.
	const res: NextApiResponseShim = {
		emit: (event, ...args) => events.emit(event, ...args),
		end(body?: string | Uint8Array | ArrayBuffer) {
			end(body ?? null);

			return res;
		},
		// `Set-Cookie` reads back as a list, as it does from Next's `res`.
		getHeader: (name: string) => {
			if (name.toLowerCase() !== 'set-cookie')
				return headers.get(name) ?? undefined;
			const cookies = headers.getSetCookie();

			return cookies.length > 0 ? cookies : undefined;
		},
		get headersSent() {
			return sent;
		},
		json(value: unknown) {
			if (!headers.has('content-type'))
				headers.set('content-type', 'application/json; charset=utf-8');
			res.end(JSON.stringify(value));

			return res;
		},
		off(event, listener) {
			events.off(event, listener);

			return res;
		},
		on(event, listener) {
			events.on(event, listener);

			return res;
		},
		once(event, listener) {
			events.once(event, listener);

			return res;
		},
		redirect(statusOrUrl: number | string, maybeUrl?: string) {
			const url =
				typeof statusOrUrl === 'string'
					? statusOrUrl
					: (maybeUrl ?? '/');
			status = typeof statusOrUrl === 'number' ? statusOrUrl : 307;
			headers.set('location', url);
			res.end();

			return res;
		},
		removeHeader: (name: string) => {
			headers.delete(name);
		},
		removeListener(event, listener) {
			events.removeListener(event, listener);

			return res;
		},
		send(body: unknown) {
			if (body === undefined || body === null) res.end();
			else if (typeof body === 'string') {
				if (!headers.has('content-type'))
					headers.set('content-type', 'text/html; charset=utf-8');
				res.end(body);
			} else if (
				body instanceof Uint8Array ||
				body instanceof ArrayBuffer
			)
				res.end(body);
			else res.json(body);

			return res;
		},
		setHeader(name: string, value: string | number | readonly string[]) {
			setValues({ [name]: value });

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
		write(chunk: string | Uint8Array) {
			written.push(bytesOf(chunk));

			return true;
		},
		// `writeHead(status, [reason], [headers])`, as on ServerResponse.
		writeHead(code, reasonOrHeaders, maybeHeaders) {
			status = code;
			setValues(
				typeof reasonOrHeaders === 'object'
					? reasonOrHeaders
					: (maybeHeaders ?? {})
			);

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

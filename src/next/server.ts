/* `next/server` for a converted app: `NextRequest` (a Fetch `Request`
 * with `nextUrl` and `cookies`) and `NextResponse` (a `Response` with
 * `json`, `redirect` and `next`). */

type Cookie = { name: string; value: string };

const parseCookies = (header: string | null) =>
	new Map(
		(header ?? '')
			.split(';')
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => {
				const index = part.indexOf('=');
				const name = index < 0 ? part : part.slice(0, index);
				const raw = index < 0 ? '' : part.slice(index + 1);
				let value = raw;
				try {
					value = decodeURIComponent(raw);
				} catch {
					// Kept as sent.
				}

				const entry: [string, Cookie] = [name, { name, value }];

				return entry;
			})
	);

export class NextRequest extends Request {
	readonly nextUrl: URL;
	readonly cookies: {
		get: (name: string) => Cookie | undefined;
		getAll: () => Cookie[];
		has: (name: string) => boolean;
	};
	constructor(input: Request | string | URL, init?: RequestInit) {
		super(input, init);
		this.nextUrl = new URL(this.url);
		const cookies = parseCookies(this.headers.get('cookie'));
		this.cookies = {
			get: (name) => cookies.get(name),
			getAll: () => [...cookies.values()],
			has: (name) => cookies.has(name)
		};
	}
}

export class NextResponse extends Response {
	static override json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		if (!headers.has('content-type'))
			headers.set('content-type', 'application/json');

		return new NextResponse(JSON.stringify(body), { ...init, headers });
	}
	static override redirect(url: string | URL, init?: number | ResponseInit) {
		const status = typeof init === 'number' ? init : (init?.status ?? 307);

		return new NextResponse(null, {
			headers: { location: String(url) },
			status
		});
	}
	/** Middleware's "carry on": nothing to do outside middleware. */
	static next(init?: ResponseInit) {
		return new NextResponse(null, init);
	}
}

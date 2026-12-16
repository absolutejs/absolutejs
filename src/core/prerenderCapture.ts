import { isPrerenderProcess } from './prerenderProcess';

const BYPASS_TOKEN_KEY = Symbol.for('absolutejs.prerenderBypassToken');
const BYPASS_HEADER = 'X-Absolute-Prerender-Bypass';
const SHELL_HEADER = 'X-Absolute-Partial-Shell';

/* The running server's own re-capture of a page (an ISR re-render or
 * `revalidatePath`), made over loopback with the per-process token, which
 * a visitor cannot send. */
export const isPageCapture = (request: Request) =>
	isPrerenderProcess() || isSignedCapture(request);
export const isSignedCapture = (request: Request) => {
	const token: unknown = Reflect.get(globalThis, BYPASS_TOKEN_KEY);

	return (
		request.headers.get(SHELL_HEADER) === '1' &&
		typeof token === 'string' &&
		request.headers.get(BYPASS_HEADER) === token
	);
};

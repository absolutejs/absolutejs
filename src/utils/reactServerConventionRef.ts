/* How a React Server Components route folder's `error` and `not-found`
 * are rendered.
 *
 * Each is a react-server bundle, rendered by the RSC page handler
 * (react/serverComponents/pageHandler.ts). The conventions resolver
 * lives in the main bundle and must not import that handler: the handler
 * imports the resolver itself (an error in an RSC page falls back to
 * the route's `error`), and the main bundle has no business carrying the
 * RSC runtime for apps that never use it. So the handler registers its
 * renderer here when it loads, through a global key every bundled copy
 * of this module shares, and the resolver asks for it. The route module
 * imports the handler at startup, so it is registered before any
 * request could need it. */

export type ReactServerConventionRenderer = (input: {
	page: string;
	props: Record<string, unknown>;
	status: number;
}) => Promise<Response>;

const RENDERER_KEY = Symbol.for('absolutejs.reactServerConventionRenderer');

const isRenderer = (value: unknown): value is ReactServerConventionRenderer =>
	typeof value === 'function';

export const reactServerConventionRenderer = () => {
	const registered: unknown = Reflect.get(globalThis, RENDERER_KEY);

	return isRenderer(registered) ? registered : undefined;
};

export const registerReactServerConventionRenderer = (
	renderer: ReactServerConventionRenderer
) => {
	Reflect.set(globalThis, RENDERER_KEY, renderer);
};

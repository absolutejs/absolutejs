import { Fragment, jsx, jsxs } from './jsxRuntimeCompat';

type JSXType = Parameters<typeof jsx>[0];
type JSXKey = Parameters<typeof jsx>[2];
type JSXProps = Parameters<typeof jsx>[1] & {
	children?: unknown;
};

export { Fragment };

/* Where each element was written (dev/jsxSourceLocations.ts): the dev
 * server adds `__absoluteSource` to the app's JSX when a visual editor asks
 * for it. It is taken off here, before React sees it, and kept against the
 * element's props, which React hands the element's fiber as its
 * `memoizedProps`. An editor reads it through
 * `globalThis.__absoluteSourceOf(props)`: a DOM node's fiber gives the line
 * that made it, and its component fibers give their call sites. */
const SOURCE_LOCATION_PROP = '__absoluteSource';
const sourceLocations = new WeakMap<object, string>();

Reflect.set(globalThis, '__absoluteSourceOf', (props: unknown) =>
	typeof props === 'object' && props !== null
		? sourceLocations.get(props)
		: undefined
);

const withoutSourceLocation = (props: JSXProps) => {
	if (
		typeof props !== 'object' ||
		props === null ||
		!(SOURCE_LOCATION_PROP in props)
	)
		return { location: undefined, props };
	const { [SOURCE_LOCATION_PROP]: location, ...rest } = props;

	return {
		location: typeof location === 'string' ? location : undefined,
		props: rest
	};
};

export const jsxDEV = (
	type: JSXType,
	props: JSXProps,
	key?: JSXKey,
	_isStaticChildren?: boolean,
	_source?: unknown,
	_self?: unknown
) => {
	const { location, props: rendered } = withoutSourceLocation(props);
	const element = Array.isArray(rendered?.children)
		? jsxs(type, rendered, key)
		: jsx(type, rendered, key);
	if (location && typeof element.props === 'object' && element.props !== null)
		sourceLocations.set(element.props, location);

	return element;
};

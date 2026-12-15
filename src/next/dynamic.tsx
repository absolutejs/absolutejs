/* `next/dynamic` for a converted app: a component loaded on demand.
 *
 * `dynamic(() => import('./Chart'))` loads the module and renders its
 * default export (or what the loader resolves to); `{ ssr: false }` keeps
 * it off the server render and mounts it in the browser, which is what
 * apps use it for (a component that touches `window`); `loading` is shown
 * meanwhile. */

import {
	type ComponentType,
	createElement,
	lazy,
	Suspense,
	useEffect,
	useState
} from 'react';

type Loaded<Props> = ComponentType<Props> | { default: ComponentType<Props> };
type Loader<Props> = () => Promise<Loaded<Props>>;
type DynamicOptions = {
	loading?: ComponentType<{
		error?: Error | null;
		isLoading?: boolean;
		pastDelay?: boolean;
	}>;
	ssr?: boolean;
};

const asModule = async <Props,>(loader: Loader<Props>) => {
	const loaded = await loader();

	return typeof loaded === 'object' && 'default' in loaded
		? loaded
		: { default: loaded };
};

export default function dynamic<Props extends object>(
	loader: Loader<Props>,
	options: DynamicOptions = {}
) {
	const Lazy = lazy(() => asModule(loader));
	const fallback = options.loading
		? createElement(options.loading, { isLoading: true, pastDelay: true })
		: null;
	const Rendered = (props: Props) =>
		createElement(Suspense, { fallback }, createElement(Lazy, props));
	if (options.ssr !== false) return Rendered;

	// Browser only: nothing on the server, the component once mounted.
	return function ClientOnly(props: Props) {
		const [mounted, setMounted] = useState(false);
		useEffect(() => setMounted(true), []);

		return mounted ? createElement(Rendered, props) : fallback;
	};
}

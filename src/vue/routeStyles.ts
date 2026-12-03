/** Build-owned CSS data, shared by SSR and the generated Vue router bridge. */
export type VueRouteStyleData = {
	version: 1;
	blocks: string[];
	routes: { path: string; blocks: number[] }[];
};

export const installVueRouteStyles = (router: {
	beforeResolve: (
		guard: (to: { matched: readonly { path: string }[] }) => void
	) => unknown;
}) => {
	if (typeof document === 'undefined') return;
	const payload = document.getElementById('absolute-spa-css');
	if (!payload) return; // Older/complex SSR routes retain the complete CSS.
	let data: unknown;
	try {
		data = JSON.parse(payload.textContent ?? '');
	} catch {
		return;
	}
	if (!isVueRouteStyleData(data)) return;
	const styles = data;
	const nonce = payload instanceof HTMLScriptElement ? payload.nonce : '';
	const installed = new Map<number, HTMLStyleElement>();
	for (const element of document.querySelectorAll<HTMLStyleElement>(
		'style[data-absolute-route-slot]'
	)) {
		const index = Number(element.dataset.absoluteRouteSlot);
		if (Number.isInteger(index)) installed.set(index, element);
	}
	// Preserve the SSR order (initial route first, then declaration order),
	// rather than letting navigation timing change stylesheet precedence.
	const order = [
		...installed.keys(),
		...styles.routes
			.map((_, index) => index)
			.filter((index) => !installed.has(index))
	];
	const add = (index: number) => {
		if (installed.has(index)) return;
		const element = document.createElement('style');
		element.dataset.absoluteRouteSlot = String(index);
		element.dataset.absolutePageCss = '';
		if (nonce) element.nonce = nonce;
		element.textContent = vueRouteStyleText(styles, index);
		const later = order
			.slice(order.indexOf(index) + 1)
			.map((id) => installed.get(id))
			.find((node) => node?.isConnected);
		const parent = payload.parentNode ?? document.head;
		let reference: Node | null =
			payload.parentNode === parent ? payload : null;
		if (later?.parentNode === parent) reference = later;
		parent.insertBefore(element, reference);
		installed.set(index, element);
	};
	router.beforeResolve((target) => {
		const paths = new Set(target.matched.map((record) => record.path));
		// Unknown/custom route records use the complete retained CSS as a safe
		// fallback, including styles for components whose route we cannot map.
		const known = new Set(styles.routes.map((route) => route.path));
		const fallback = [...paths].some((path) => !known.has(path));
		styles.routes.forEach((route, index) => {
			if (fallback || paths.has(route.path)) add(index);
		});
	});
};
export const isVueRouteStyleData = (
	value: unknown
): value is VueRouteStyleData => {
	if (!value || typeof value !== 'object') return false;
	const version: unknown = Reflect.get(value, 'version');
	const blocks: unknown = Reflect.get(value, 'blocks');
	const routes: unknown = Reflect.get(value, 'routes');
	if (
		version !== 1 ||
		!Array.isArray(blocks) ||
		!blocks.every((block: unknown) => typeof block === 'string') ||
		!Array.isArray(routes)
	)
		return false;

	return routes.every((route: unknown) => {
		if (!route || typeof route !== 'object') return false;
		const path: unknown = Reflect.get(route, 'path');
		const ids: unknown = Reflect.get(route, 'blocks');

		return (
			typeof path === 'string' &&
			Array.isArray(ids) &&
			ids.every(
				(id: unknown) =>
					typeof id === 'number' &&
					Number.isInteger(id) &&
					id >= 0 &&
					id < blocks.length
			)
		);
	});
};
export const vueRouteStyleText = (data: VueRouteStyleData, index: number) =>
	data.routes[index]?.blocks.map((id) => data.blocks[id]).join('\n') ?? '';

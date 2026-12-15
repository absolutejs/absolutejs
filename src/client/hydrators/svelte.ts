import { hydrate as hydrateSvelte, mount, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { registerIslandDisposer } from '../islandDisposers';
import { registerIslandPropsUpdater } from '../islandPropsUpdates';

const svelteIslandInstances = new WeakMap<
	HTMLElement,
	Record<string, unknown>
>();

const isPropsRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/* So a soft navigation can unmount this instance with the body it lives in
 * (client/islandDisposers.ts). Svelte's `unmount` is async, which is why
 * the registry awaits its disposers. */
const registerInstanceDisposer = (
	element: HTMLElement,
	instance: Record<string, unknown>
) => {
	registerIslandDisposer(element, async () => {
		svelteIslandInstances.delete(element);
		await unmount(instance);
	});
};

/* Props that can change after the island is mounted
 * (client/islandPropsUpdates.ts), as the page bootstrap gives a Svelte
 * page (build/compileSvelte.ts): an object that hands back the CURRENT
 * props and tells Svelte it was read, so when new ones come everything
 * that read a prop runs again and nothing else does. The instance is never
 * unmounted, so its own state stays. */
const liveProps = (element: HTMLElement, initial: unknown) => {
	let current: Record<string, unknown> = isPropsRecord(initial)
		? initial
		: {};
	let announce: (() => void) | undefined;
	const reading = createSubscriber((update) => {
		announce = update;

		return () => {
			announce = undefined;
		};
	});
	registerIslandPropsUpdater(element, (props) => {
		current = props;
		announce?.();
	});

	return new Proxy<Record<string, unknown>>(
		{},
		{
			get: (_target, key) => {
				reading();

				return Reflect.get(current, key);
			},
			getOwnPropertyDescriptor: (_target, key) => {
				reading();
				const found = Reflect.getOwnPropertyDescriptor(current, key);

				return found
					? {
							configurable: true,
							enumerable: found.enumerable,
							value: found.value,
							writable: true
						}
					: undefined;
			},
			has: (_target, key) => {
				reading();

				return key in current;
			},
			ownKeys: () => {
				reading();

				return Reflect.ownKeys(current);
			}
		}
	);
};

export const hydrateSvelteIsland = (
	component: import('svelte').Component<Record<string, unknown>>,
	element: HTMLElement,
	props: unknown
) => {
	const instance = hydrateSvelte(component, {
		props: liveProps(element, props),
		target: element
	});
	svelteIslandInstances.set(element, instance);
	registerInstanceDisposer(element, instance);
};

export const isSvelteComponent = (
	value: unknown
): value is import('svelte').Component<Record<string, unknown>> =>
	typeof value === 'function';

/** Dev HMR: replace a hydrated island with a fresh mount of the rebuilt
 *  component. Its local state starts over; island stores keep theirs. */
export const remountSvelteIsland = async (
	component: import('svelte').Component<Record<string, unknown>>,
	element: HTMLElement,
	props: unknown
) => {
	const instance = svelteIslandInstances.get(element);
	if (instance) await unmount(instance);
	element.replaceChildren();
	const next = mount(component, {
		props: liveProps(element, props),
		target: element
	});
	svelteIslandInstances.set(element, next);
	registerInstanceDisposer(element, next);
};

import type { DefineSetupFnComponent } from 'vue';
import type {
	IslandDeferProp,
	IslandRegistryInput,
	IslandRenderProps,
	IslandSlotsProp,
	UnregisteredIslandRenderProps
} from '../../types/island';
import type { RegisteredIslandRegistry } from '../../types/islandRegistration';

/** What Vue's `<Island>` takes. Checked against the app's registry once it
 *  is declared (`IslandRegistration`); until then anything, including
 *  `props` as JSON, as `<absolute-island>` takes it. */
export type VueIslandProps =
	(RegisteredIslandRegistry extends IslandRegistryInput
		? IslandRenderProps
		: | UnregisteredIslandRenderProps
			| (Omit<UnregisteredIslandRenderProps, 'props'> & {
					props: string;
			  })) &
		Pick<IslandSlotsProp<never>, 'noscriptSlots'> &
		Pick<IslandDeferProp<never>, 'defer'>;

/* Written out, not inferred: an inferred type would be resolved when the
 * framework itself compiles, where no registry is declared, and published
 * that way. A named alias is evaluated in the app, where it is. */
export type VueIslandComponent = DefineSetupFnComponent<VueIslandProps>;

/** The names Vue passes to `setup`; any other attribute falls through. */
export const VUE_ISLAND_PROPS: (keyof VueIslandProps)[] = [
	'component',
	'defer',
	'framework',
	'hydrate',
	'noscriptSlots',
	'persist',
	'props'
];

import type { IslandRegistryInput } from './island';

/** Your app's island registry, declared once so every `<Island>` in every
 *  framework checks its `component`, `framework` and `props` against it:
 *
 *  ```ts
 *  // islands/registry.ts
 *  export const islandRegistry = defineIslandRegistry({ … });
 *
 *  declare module '@absolutejs/absolute/islands' {
 *  	interface IslandRegistration {
 *  		registry: typeof islandRegistry;
 *  	}
 *  }
 *  ```
 *
 *  The type comes from the registry's own source, never from build output,
 *  so it is current the moment the file is saved. The module augmented is
 *  the one the registry imports `defineIslandRegistry` from: TypeScript 7
 *  only merges into a module the file imports. Until it is declared,
 *  `<Island>` takes any component name and any props. */
export interface IslandRegistration {}

/** The registry declared in `IslandRegistration`, or `undefined` when none
 *  is. */
export type RegisteredIslandRegistry = IslandRegistration extends {
	registry: infer Registry extends IslandRegistryInput;
}
	? Registry
	: undefined;

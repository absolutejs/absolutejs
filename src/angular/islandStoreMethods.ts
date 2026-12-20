/* What `IslandStore` does, shared by its server and browser declarations
 * (islandStore.ts, islandStore.browser.ts). */
import { Observable } from 'rxjs';
import type { StoreApi } from 'zustand/vanilla';
import {
	readIslandStore,
	subscribeIslandStore,
	type IslandStoreState
} from '../client/islandStore';

export class IslandStoreMethods {
	get<TState extends IslandStoreState, TSelected>(
		store: StoreApi<TState>,
		selector: (state: TState) => TSelected
	) {
		return readIslandStore(store, selector);
	}

	select<TState extends IslandStoreState, TSelected>(
		store: StoreApi<TState>,
		selector: (state: TState) => TSelected
	) {
		return new Observable<TSelected>((subscriber) => {
			subscriber.next(readIslandStore(store, selector));

			return subscribeIslandStore(store, selector, (value) => {
				subscriber.next(value);
			});
		});
	}
}

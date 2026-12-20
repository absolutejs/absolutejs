import { Injectable } from '@angular/core';
import { IslandStoreMethods } from './islandStoreMethods';

/* The server's: `Injectable(...)` compiles the provider lazily, the first
 * time it is injected, which the server, loading this package unlinked,
 * can do. The browser's is declared (islandStore.browser.ts). */
class IslandStoreImpl extends IslandStoreMethods {}

Injectable({
	providedIn: 'root'
})(IslandStoreImpl);

export const IslandStore = IslandStoreImpl;

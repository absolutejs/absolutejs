// Browser entry — same shape as ./index.ts. Components are imported by
// their .svelte path; this entry exposes only the runtime API.

export { goto } from './goto';
export { cachedGuard, invalidateGuards } from './guardCache';
export { NavigationRedirect, redirect } from './guards';
export { beforeNavigate, preloadRoute } from './navigation';
export { page } from './page.svelte';
export { pushState, replaceState } from './pushState';

export type {
	ExtractRouteParams,
	GotoOptions,
	GuardCacheOptions,
	LazyRouteLoader,
	LazyRouteModule,
	LinkPrefetchMode,
	NavigationContext,
	NavigationOutcome,
	NavigationRedirectTarget,
	NavigationType,
	PageState,
	RouteGuard,
	RouteGuardResult,
	RouteLoad,
	RouteLoadContext,
	RouterMode,
	RouterScrollBehavior,
	ScrollBehaviorContext,
	ScrollBehaviorResult,
	ScrollPosition
} from '../../../types/svelteRouter';

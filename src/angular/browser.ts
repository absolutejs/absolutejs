export {
	ABSOLUTE_HTTP_TRANSFER_CACHE_SKIP_HEADER,
	buildAbsoluteHttpTransferCacheOptions
} from './httpTransferCache';
export {
	createDeterministicRandom,
	DETERMINISTIC_NOW,
	DETERMINISTIC_RANDOM,
	DETERMINISTIC_SEED,
	provideDeterministicEnv
} from './deterministicEnv';
export {
	useFormAction,
	usePageContext,
	usePageData,
	useResource,
	useSubscription,
	useTimers
} from './composables';
export type {
	FormAction,
	Observer,
	Resource,
	ResourceFetcher,
	ResourceMutator,
	ResourceOptions,
	ResourceStart
} from './composables';
export { preserveAcrossHmr } from './preserveAcrossHmr';
export { Island } from './Island.browser';
export { withPendingTask } from './pendingTask';

export const renderIsland = async () => {
	throw new Error(
		'renderIsland is server-only. Use it during SSR, not in the browser.'
	);
};
export { IslandStore } from './islandStore.browser';
/* The package's components, as the precompiled copies
 * `@absolutejs/absolute/angular/components` ships (partial declarations
 * the app's linker links), not the decorated sources: decorators compile
 * in the browser through `new Function`, which a CSP without
 * 'unsafe-eval' (secureHeaders()' default) refuses. Kept external by the
 * package build, so a page and its islands resolve one module and define
 * each class once. */
export {
	ABSOLUTE_I18N,
	CsrfFieldComponent,
	DeferErrorTemplateDirective,
	DeferFallbackTemplateDirective,
	DeferResolvedTemplateDirective,
	DeferSlotComponent,
	ImageComponent,
	StreamSlotComponent,
	TPipe
} from '@absolutejs/absolute/angular/components';
export type { AngularI18n } from './components/i18n.token';
export { ABSOLUTE_I18N_PAYLOAD, injectI18n, provideAbsoluteI18n } from './i18n';

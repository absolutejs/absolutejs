import { getAngularDeps } from './angularDeps';
import { warnUndeclaredIslandProps } from '../core/undeclaredIslandProps';
import { renderAngularApp } from './ssrRender';
import { getSsrContextId } from '../utils/registerClientScript';
import { readPageNonce } from '../dev/client/cspNonce';
import { isAngularZoneMode } from './zoneRuntime';

const angularIslandSelector = 'abs-angular-island';

export const getAngularIslandSelector = (_islandId: string) =>
	angularIslandSelector;
export const isAngularComponent = (
	value: unknown
): value is import('@angular/core').Type<object> => typeof value === 'function';

const getSelectorFromRenderedIsland = (rootElement: HTMLElement) => {
	const firstChild = rootElement.firstElementChild;
	if (!(firstChild instanceof HTMLElement)) {
		return null;
	}

	const selector = firstChild.tagName.toLowerCase();

	return selector.length > 0 ? selector : null;
};

const getClientAngularComponentSelector = (
	component: import('@angular/core').Type<object>
) => {
	const maybeDef = Reflect.get(component, 'ɵcmp');
	if (typeof maybeDef !== 'object' || maybeDef === null) {
		return null;
	}

	const maybeSelectors = Reflect.get(maybeDef, 'selectors');
	if (!Array.isArray(maybeSelectors)) {
		return null;
	}

	const [firstSelectorGroup] = maybeSelectors;
	if (!Array.isArray(firstSelectorGroup)) {
		return null;
	}

	const [selector] = firstSelectorGroup;

	return typeof selector === 'string' && selector.length > 0
		? selector
		: null;
};

/* zone.js is in the document when the app runs Angular in zone mode
 * (`angular.changeDetection: 'zone'`): the Angular page's index and every
 * Angular island entry import it first. Islands then follow the page,
 * with zone change detection; without it they stay zoneless. */
const isZoneLoaded = () =>
	typeof Reflect.get(globalThis, 'Zone') === 'function';

const createAngularIslandApp = async () => {
	const {
		CSP_NONCE,
		EnvironmentInjector,
		NgZone,
		provideZoneChangeDetection,
		provideZonelessChangeDetection
	} = await import('@angular/core');
	const { createApplication } = await import('@angular/platform-browser');
	// Under secureHeaders(), the <style> elements Angular adds for island
	// components need the page's nonce.
	const nonce = readPageNonce();
	const app = await createApplication({
		providers: [
			isZoneLoaded()
				? provideZoneChangeDetection({ eventCoalescing: true })
				: provideZonelessChangeDetection(),
			...(nonce ? [{ provide: CSP_NONCE, useValue: nonce }] : [])
		]
	});
	const environmentInjector = app.injector.get(EnvironmentInjector);
	const ngZone = app.injector.get(NgZone);

	return { app, environmentInjector, ngZone };
};

let angularIslandAppPromise: Promise<{
	app: import('@angular/core').ApplicationRef;
	environmentInjector: import('@angular/core').EnvironmentInjector;
	ngZone: import('@angular/core').NgZone;
}> | null = null;

const getAngularIslandApp = async () => {
	if (!angularIslandAppPromise) {
		angularIslandAppPromise = createAngularIslandApp();
	}

	return angularIslandAppPromise;
};

type AngularIslandWrapperMetadata = {
	deps: Awaited<ReturnType<typeof getAngularDeps>>;
	propsToken: import('@angular/core').InjectionToken<Record<string, unknown>>;
	selector: string;
	WrapperComponent: import('@angular/core').Type<object>;
};

const wrapperMetadataCache = new Map<
	string,
	Promise<AngularIslandWrapperMetadata>
>();
const requestRenderCache = new Map<string, Map<string, string>>();

const getRequestRenderCache = () => {
	const requestId = getSsrContextId();
	if (!requestId) {
		return null;
	}

	const cached = requestRenderCache.get(requestId);
	if (cached) {
		return cached;
	}

	const renderCache = new Map<string, string>();
	requestRenderCache.set(requestId, renderCache);

	return renderCache;
};

const getAngularIslandWrapperKey = (
	component: import('@angular/core').Type<object>,
	_islandId: string
) => {
	const componentName =
		typeof component.name === 'string' && component.name.length > 0
			? component.name
			: 'AngularIsland';

	return `${componentName}:${angularIslandSelector}`;
};

const getIslandRenderCacheKey = (
	component: import('@angular/core').Type<object>,
	props: Record<string, unknown>
) => {
	const componentName =
		typeof component.name === 'string' && component.name.length > 0
			? component.name
			: 'AngularIsland';

	return `${componentName}:${JSON.stringify(props)}`;
};

const buildAngularIslandWrapperMetadata = async (
	component: import('@angular/core').Type<object>,
	islandId: string,
	wrapperKey: string
) => {
	// Resolve Angular through getAngularDeps so the wrapper is built with the
	// SAME Angular instance that renders it. In production server-side imports
	// point at the pre-linked Angular vendor bundle; bare `@angular/*` imports
	// here would instead resolve to node_modules, giving the wrapper component
	// (its decorator, InjectionToken and inject) a different Angular instance
	// than the render pipeline's injector — every cross-instance token lookup
	// then fails with NG0201. (Dev uses a single node_modules Angular, so this
	// only manifests in production.)
	const deps = await getAngularDeps();
	const { Component, InjectionToken, NgComponentOutlet, inject } = deps;
	const selector = getAngularIslandSelector(islandId);
	const propsToken = new InjectionToken<Record<string, unknown>>(
		`${wrapperKey}:props`
	);

	class AngularIslandWrapperComponent {
		component = component;
		props = inject(propsToken);
	}

	return {
		deps,
		propsToken,
		selector,
		WrapperComponent: Component({
			imports: [NgComponentOutlet, component],
			selector,
			standalone: true,
			template:
				'<ng-container *ngComponentOutlet="component; inputs: props"></ng-container>'
		})(AngularIslandWrapperComponent)
	};
};

const createAngularIslandWrapper = async (
	component: import('@angular/core').Type<object>,
	islandId: string
) => {
	const wrapperKey = getAngularIslandWrapperKey(component, islandId);
	const cached = wrapperMetadataCache.get(wrapperKey);
	if (cached) {
		return cached;
	}

	const metadataPromise = buildAngularIslandWrapperMetadata(
		component,
		islandId,
		wrapperKey
	);

	wrapperMetadataCache.set(wrapperKey, metadataPromise);

	return metadataPromise;
};

const extractAngularIslandRoot = (html: string, selector: string) => {
	const openTag = `<${selector}`;
	const start = html.indexOf(openTag);
	if (start < 0) {
		throw new Error(`Could not find Angular island root "${selector}".`);
	}

	const endTag = `</${selector}>`;
	const end = html.indexOf(endTag, start);
	if (end < 0) {
		throw new Error(`Could not close Angular island root "${selector}".`);
	}

	return html.slice(start, end + endTag.length);
};

export const mountAngularIsland = async <Props extends Record<string, unknown>>(
	component: import('@angular/core').Type<object>,
	element: HTMLElement,
	props: Props,
	islandId: string
) => {
	await import('@angular/compiler');
	const { createComponent, reflectComponentType } =
		await import('@angular/core');
	const selector = getAngularIslandSelector(islandId);
	const { app, environmentInjector, ngZone } = await getAngularIslandApp();
	const [
		{ registerIslandDisposer },
		{ registerIslandPropsUpdater },
		{ liftIslandSlots, restoreIslandSlots }
	] = await Promise.all([
		import('../client/islandDisposers'),
		import('../client/islandPropsUpdates'),
		import('../client/islandSlots')
	]);

	const mountIntoIsland = () => {
		let rootElement = element.querySelector(selector);
		if (!(rootElement instanceof HTMLElement)) {
			element.innerHTML = `<${selector}></${selector}>`;
			rootElement = element.querySelector(selector);
		}
		if (!(rootElement instanceof HTMLElement)) return app;

		const componentSelector =
			getClientAngularComponentSelector(component) ??
			getSelectorFromRenderedIsland(rootElement);
		if (!componentSelector) return app;

		rootElement.innerHTML = `<${componentSelector}></${componentSelector}>`;
		const hostElement = rootElement.querySelector(componentSelector);
		if (!(hostElement instanceof HTMLElement)) return app;

		/* Props go to the inputs the component declares, by the names a
		 * template binds them with — signal inputs, models and `@Input()`
		 * alike. Every declared input can be given a value at any time, so
		 * a prop that first appears on a later refresh reaches the island
		 * too (client/islandPropsUpdates.ts); an input no prop has been
		 * given keeps the component's own default. */
		const declared = new Set(
			(reflectComponentType(component)?.inputs ?? []).map(
				({ templateName }) => templateName
			)
		);
		const componentRef = createComponent(component, {
			environmentInjector,
			hostElement
		});
		const giveProps = (next: Record<string, unknown>) => {
			Object.entries(next).forEach(([name, value]) => {
				if (declared.has(name)) componentRef.setInput(name, value);
			});
		};
		giveProps(props);
		app.attachView(componentRef.hostView);
		componentRef.changeDetectorRef.detectChanges();
		window.__ABS_ANGULAR_ISLAND_APPS__ ??= [];
		window.__ABS_ANGULAR_ISLAND_APPS__.push(app);
		/* So a soft navigation can tear this island down with the body it lives
		 * in (client/islandDisposers.ts). Detached from the application before
		 * it is destroyed, or the app keeps change-detecting a dead view. The
		 * shared island application itself is deliberately left running: it is
		 * created once per document and the next page's islands attach to it. */
		registerIslandDisposer(element, () => {
			app.detachView(componentRef.hostView);
			componentRef.destroy();
		});
		registerIslandPropsUpdater(element, (next) => {
			ngZone.run(() => {
				giveProps(next);
				componentRef.changeDetectorRef.detectChanges();
			});
		});

		return app;
	};

	/* Server-rendered slot content (client/islandSlots.ts). An Angular
	 * island is not hydrated: mountIntoIsland replaces its markup, so the content
	 * is taken out first, in the same task, and the `<absolute-slot>`
	 * elements Angular renders take it back as they connect. */
	liftIslandSlots(element);
	try {
		/* Inside the island application's zone, so in zone mode the
		 * listeners and timers the component sets up are tracked and run
		 * change detection (the islands runtime calls this from outside
		 * any zone). Zoneless, NgZone is a no-op and this is a plain call. */
		return ngZone.run(mountIntoIsland);
	} finally {
		restoreIslandSlots(element);
	}
};
/* Angular warns (NG0912) when two component classes produce the same
 * component ID. A re-mount brings a new class for the same component, and a
 * logic-only edit leaves its ID unchanged, so every such edit would warn
 * about the island colliding with its own previous version. Muted while a
 * re-mount runs, and only that warning: a real collision between two
 * different components already warned when they were first mounted. */
const muteRemountIdCollisions = () => {
	const { warn } = console;
	console.warn = (...args: unknown[]) => {
		const [first] = args;
		if (typeof first === 'string' && first.includes('NG0912')) return;
		warn.apply(console, args);
	};

	return () => {
		console.warn = warn;
	};
};

/** Dev HMR (client/islandRuntime.ts): mounts a rebuilt component into an
 *  island in place of the old one, without reloading the page. The island's
 *  own state starts over; everything else on the page keeps its state.
 *  Slot content is lifted out before the old component is destroyed, since
 *  it sits inside the `<absolute-slot>` elements that component rendered,
 *  and islands inside it stay mounted. */
export const remountAngularIsland = async <
	Props extends Record<string, unknown>
>(
	component: import('@angular/core').Type<object>,
	element: HTMLElement,
	props: Props,
	islandId: string
) => {
	const [{ disposeIslandsIn }, { liftIslandSlots }] = await Promise.all([
		import('../client/islandDisposers'),
		import('../client/islandSlots')
	]);
	liftIslandSlots(element);
	await disposeIslandsIn(element, (island) => island !== element);
	/* Whatever the destroyed component left in the island's root (empty
	 * slot elements) would read as slot content to lift again. */
	element
		.querySelector(getAngularIslandSelector(islandId))
		?.replaceChildren();
	const unmute = muteRemountIdCollisions();
	try {
		return await mountAngularIsland(component, element, props, islandId);
	} finally {
		unmute();
	}
};

export const renderAngularIslandToHtml = async <
	Props extends Record<string, unknown>
>(
	component: import('@angular/core').Type<object>,
	allProps: Props,
	islandId: string,
	/** The island's registry name, for the undeclared-input warning. */
	name = component.name
) => {
	/* Only the inputs the component declares, as the browser mount gives
	 * it; any other name is reported in development and dropped. */
	const { reflectComponentType } = await getAngularDeps();
	const declared = new Set(
		(reflectComponentType(component)?.inputs ?? []).map(
			({ templateName }) => templateName
		)
	);
	warnUndeclaredIslandProps({
		component: name,
		declared,
		framework: 'angular',
		props: allProps
	});
	const props = Object.fromEntries(
		Object.entries(allProps).filter(([key]) => declared.has(key))
	);
	const requestCache = getRequestRenderCache();
	const renderCacheKey = getIslandRenderCacheKey(component, props);
	const cachedHtml = requestCache?.get(renderCacheKey);
	if (cachedHtml) {
		return cachedHtml;
	}

	const { deps, propsToken, selector, WrapperComponent } =
		await createAngularIslandWrapper(component, islandId);

	const providers: (
		| import('@angular/core').Provider
		| import('@angular/core').EnvironmentProviders
	)[] = [
		deps.provideServerRendering(),
		// In zone mode the server has zone.js loaded: render the island
		// with zone change detection like the pages, which also keeps
		// Angular from warning (NG0914) on every island render.
		isAngularZoneMode()
			? deps.provideZoneChangeDetection({ eventCoalescing: true })
			: deps.provideZonelessChangeDetection(),
		{ provide: deps.APP_BASE_HREF, useValue: '/' },
		{ provide: propsToken, useValue: props }
	];
	const document = `<!DOCTYPE html><html><body><${selector}></${selector}></body></html>`;
	/* Through the shared render so an island gets the early hand-off
	 * too: each one otherwise waited out its own timer tick, and a page
	 * renders its islands one after another. */
	const html = await renderAngularApp(
		deps,
		WrapperComponent,
		providers,
		document,
		'/'
	);
	const islandHtml = extractAngularIslandRoot(html, selector);
	requestCache?.set(renderCacheKey, islandHtml);

	return islandHtml;
};

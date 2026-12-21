import '@angular/localize/init';
import { loadTranslations } from '@angular/localize';
import {
	isAngularLocalizePayload,
	LOCALIZE_PAYLOAD_ID
} from './localizePayload';

/* The browser half of `angular.localize`, published as
 * `@absolutejs/absolute/angular/localize`. A page's generated index
 * imports it before the page module, so `$localize` exists and holds the
 * page's translations before any component or module-level `$localize`
 * runs.
 *
 * Angular translates a component's text once, the first time it renders,
 * and keeps the result for every later render in this document. So the
 * locale cannot change in place: a page in a different locale from the
 * one this document started in reloads, and the server renders it whole. */

const readPayload = () => {
	const text = document.getElementById(LOCALIZE_PAYLOAD_ID)?.textContent;
	if (!text) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);

		return isAngularLocalizePayload(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

/** Loads the translations the current document carries. The index calls
 *  it again before bootstrapping, for a page a navigation swapped in after
 *  this module had already run. */
export const loadAngularLocalizePayload = () => {
	const payload = readPayload();
	if (!payload) return;
	const localize: unknown = Reflect.get(globalThis, '$localize');
	if (typeof localize !== 'function') return;
	const previous: unknown = Reflect.get(localize, 'locale');
	if (typeof previous === 'string' && previous !== payload.locale) {
		window.location.reload();

		return;
	}
	Reflect.set(localize, 'locale', payload.locale);
	// None (the source locale): `$localize` stays as it is, rendering the
	// source text, rather than looking up and warning about every message.
	if (Object.keys(payload.translations).length > 0)
		loadTranslations(payload.translations);
};

loadAngularLocalizePayload();

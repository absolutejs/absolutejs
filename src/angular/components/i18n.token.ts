import { InjectionToken } from '@angular/core';

/* The token the `t` pipe injects, and the only thing it knows about i18n.
 *
 * Declared here, beside the pipe, and deliberately self-contained: every
 * file in this directory is copied into a temp workspace for Angular's
 * partial compilation, where an import that leaves the directory cannot
 * resolve. `src/angular/i18n.ts` provides the token and owns the real
 * translator, which is where `types/i18n.ts` and the message formatter
 * live. */

/** What a component or pipe needs from the current locale. A superset
 *  arrives in practice — this is the part the pipe depends on. */
export type AngularI18n = {
	dir: 'ltr' | 'rtl';
	locale: string;
	t(key: string, params?: Record<string, unknown>): string;
};

/* One token however many copies of this file a page loads: the main
 * entry bundles one and `@absolutejs/absolute/angular/components` ships
 * another, and `provideAbsoluteI18n()` from the first has to reach a `t`
 * pipe from the second. DI matches tokens by identity, so the first copy
 * to load makes it and every other copy takes that one. */
const TOKEN_KEY = Symbol.for('absolutejs.angular.i18nToken');

const created = new InjectionToken<AngularI18n>('absolutejs.i18n');
// By Angular's own marker, not `instanceof`: the copy that made the token
// may have been loaded with another copy of Angular (the server's).
const isToken = (value: unknown): value is typeof created =>
	typeof value === 'object' &&
	value !== null &&
	Reflect.get(value, 'ngMetadataName') === 'InjectionToken';
const existing: unknown = Reflect.get(globalThis, TOKEN_KEY);
if (!isToken(existing)) Reflect.set(globalThis, TOKEN_KEY, created);

export const ABSOLUTE_I18N = isToken(existing) ? existing : created;

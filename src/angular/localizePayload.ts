import type { AngularLocalizePayload } from '../../types/angularLocalize';

/* The page payload `angular.localize` hands the browser, shared by the
 * server that writes it (localize.ts) and the browser module that reads it
 * (localizeBrowser.ts). Dependency-free, so the browser half stays small.
 *
 * It rides a JSON script rather than an executable one: a JSON script
 * needs no CSP nonce, and the browser reads it by id whenever a page
 * starts, which is also after a navigation swapped the document in. */

export const LOCALIZE_PAYLOAD_ID = '__absolute_localize';

const isStringRecord = (value: unknown): value is Record<string, string> =>
	typeof value === 'object' &&
	value !== null &&
	Object.values(value).every((entry) => typeof entry === 'string');

export const isAngularLocalizePayload = (
	value: unknown
): value is AngularLocalizePayload =>
	typeof value === 'object' &&
	value !== null &&
	'locale' in value &&
	typeof value.locale === 'string' &&
	'translations' in value &&
	isStringRecord(value.translations);

/** `payload` as a JSON script for the page's head. `<` is escaped so no
 *  translation can close the script early. */
export const localizePayloadScript = (payload: AngularLocalizePayload) =>
	`<script type="application/json" id="${LOCALIZE_PAYLOAD_ID}">${JSON.stringify(
		payload
	).replace(/</g, '\\u003c')}</script>`;

/** `headTag` with `payload` in it, or as it was without one. */
export const withLocalizePayload = (
	headTag: string,
	payload: AngularLocalizePayload | undefined
) => {
	if (!payload) return headTag;
	const end = headTag.lastIndexOf('</head>');
	const script = localizePayloadScript(payload);
	if (end < 0) return `${headTag}${script}`;

	return `${headTag.slice(0, end)}${script}${headTag.slice(end)}`;
};

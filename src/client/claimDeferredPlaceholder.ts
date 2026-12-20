/* What a host framework's browser `Island` needs to hydrate over a
 * deferred island's placeholder (core/deferredIslands.ts): the server's
 * placeholder for this instance, by the id both sides draw from the
 * framework's `useId()`, with what it holds now — the fallback, the
 * streamed island, or the fetched one. Undefined when there is no server
 * markup to find, as in a client-side render. */
const PLACEHOLDER_ATTRIBUTE = 'data-absolute-defer';

export const claimDeferredPlaceholder = (id: string) => {
	if (typeof document === 'undefined') return undefined;
	const element = Array.from(
		document.querySelectorAll(`[${PLACEHOLDER_ATTRIBUTE}]`)
	).find((candidate) => candidate.getAttribute(PLACEHOLDER_ATTRIBUTE) === id);
	if (!element) return undefined;

	return {
		attributes: Object.fromEntries(
			element
				.getAttributeNames()
				.map((name) => [name, element.getAttribute(name) ?? ''])
		),
		innerHTML: element.innerHTML
	};
};

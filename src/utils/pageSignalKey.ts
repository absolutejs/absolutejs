/* The key an error carries to say the page answers with something other
 * than itself (core/pageSignal.ts): a `Symbol.for`, so an adapter's error
 * class, in browser code or another copy of the package, needs nothing
 * else from the framework to carry one. */

export const PAGE_SIGNAL = Symbol.for('absolutejs.page-signal');

/** What an error's `[PAGE_SIGNAL]` holds. */
export type PageSignal =
	| { kind: 'not-found' }
	| { kind: 'redirect'; location: string; status: number };

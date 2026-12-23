/* The attribute on the script tag `navigation: true` adds to a static
 * HTML or HTMX page (build/navigationAutoEnable.ts), in a module of its
 * own because the build writes it and the navigation layer reads it.
 *
 * The layer never runs that script when it swaps such a page in: the
 * script's only job is to install the layer, and the layer doing the swap
 * is already installed. Recreating it would fetch the bundle again under a
 * fresh URL on every visit and run a second copy that returns at once. */

/* Not `data-absolute-navigation`: the dev toolbar already writes that
 * attribute, and the dev HMR client a page carries contains the string. */
export const NAVIGATION_SCRIPT_MARKER = 'data-absolute-navigation-layer';

/** True in the temporary server build/start/compile run to render pages
 *  (`ABSOLUTE_PRERENDER=1`). The framework's own check: unlike the public
 *  `isPrerendering()`, asking it never marks the page being rendered as
 *  guarded (core/guardProbe.ts). */
export const isPrerenderProcess = () => process.env.ABSOLUTE_PRERENDER === '1';

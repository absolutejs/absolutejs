import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		'An HTML or HTMX page that links its script by an absolute TypeScript path (`<script src="/html/scripts/app.ts">`) now gets the compiled script. Absolute paths were left as written, so the built page linked a `.ts` file that is not in the build and the script failed to load in production. Absolute `.js` and `.css` paths and full URLs are still served as written.',
	symbols: []
};

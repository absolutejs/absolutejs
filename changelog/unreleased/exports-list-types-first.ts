import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		"Every `@absolutejs/absolute` export lists its types first. With `browser` or `import` ahead of them, a checker that resolves with that condition and allows JavaScript (`allowJs`, or svelte-check's `browser` condition) read the built bundle in place of the declarations: types it inferred from JavaScript, and none of the type-only exports.",
	symbols: ['ImageComponent']
};

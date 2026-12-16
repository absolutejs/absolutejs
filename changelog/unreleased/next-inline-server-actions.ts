import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"The Next.js App Router conversion moves inline `'use server'` functions to a generated `'use server'` module beside their file, with what they captured from their component as leading parameters, and binds those values where the function was with `nextCapture` (`@absolutejs/absolute/next`): signed with `ABSOLUTE_SECRET` for that action, so the browser can neither alter them nor move them to another action. The routes with one render on the server only."
};

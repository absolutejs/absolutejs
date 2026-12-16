import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"`useFormAction` (React, Vue, Angular) and Svelte's `formAction` take a converted Next.js server action as well as a `form` route's path: `useFormAction(createTodo)` posts to the action's route, and `data` is the action's result, typed from the action, with its `Date`s and `Map`s.",
	symbols: ['formAction', 'useFormAction']
};

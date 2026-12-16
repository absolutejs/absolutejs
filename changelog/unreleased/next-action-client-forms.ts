import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"In a converted Next.js app, `<form action={serverAction}>` where React runs in the browser stays as written: the stand-in carries React's `$$FORM_ACTION`, so the form posts to the action's route before hydration and without JavaScript, and React calls the action once hydrated (`useFormStatus`, the form reset). `useActionState` keeps its result across a submission without JavaScript: pages and React islands render and hydrate with React's `formState`."
};

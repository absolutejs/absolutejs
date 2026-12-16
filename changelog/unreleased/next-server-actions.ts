import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"The Next.js App Router conversion turns server actions into form actions: each `'use server'` module stays on the server, mounted by `nextServerActions` (`@absolutejs/absolute/next`) as a form route per action (working without JavaScript) and a call route; the app's pages and components import a generated stand-in typed as the original (`nextAction` from `@absolutejs/absolute/next/action`), and `<form action={create}>` becomes `<form {...nextForm(create)}>`. `bind`, FormData arguments, `redirect()` and `notFound()` work as in Next, and `revalidatePath()` inside an action called from the browser refreshes the page in place. A form action's `redirect` function may now return undefined, meaning back to the page the form was on.",
	symbols: [
		'FormActionOptions',
		'refresh',
		'revalidatePath',
		'revalidateTag',
		'updateTag'
	]
};

/* `next/error` for a converted app: Next's default error page component. */

import { createElement } from 'react';

const MESSAGES: Record<number, string> = {
	400: 'Bad Request',
	404: 'This page could not be found',
	405: 'Method Not Allowed',
	500: 'Internal Server Error'
};

export default function Error({
	statusCode,
	title
}: {
	statusCode: number;
	title?: string;
}) {
	const message =
		title ?? MESSAGES[statusCode] ?? 'An unexpected error has occurred';

	return createElement(
		'div',
		{
			style: {
				alignItems: 'center',
				display: 'flex',
				flexDirection: 'column',
				fontFamily: 'system-ui, sans-serif',
				height: '100vh',
				justifyContent: 'center'
			}
		},
		createElement(
			'h1',
			{ style: { fontSize: 24, fontWeight: 500, margin: 0 } },
			`${statusCode}`
		),
		createElement(
			'h2',
			{ style: { fontSize: 14, fontWeight: 400, margin: '8px 0 0' } },
			`${message}.`
		)
	);
}

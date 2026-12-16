/* `next/document` for a converted app: `Html`, `Head`, `Main` and
 * `NextScript` render the document's own elements; the page goes where
 * `<Main />` is (app.tsx provides it). */

import {
	createElement,
	type HTMLAttributes,
	type ReactNode,
	useContext
} from 'react';
import { sharedContext } from './sharedContext';

export const DocumentMain = sharedContext<ReactNode>('document-main', null);

export type DocumentContext = Record<string, unknown> & {
	renderPage?: unknown;
};
export type DocumentInitialProps = { html?: string; styles?: ReactNode };
export type DocumentProps = Record<string, unknown>;

export const Head = ({ children, ...props }: HTMLAttributes<HTMLHeadElement>) =>
	createElement(
		'head',
		props,
		createElement('meta', { charSet: 'utf-8' }),
		createElement('meta', {
			content: 'width=device-width',
			name: 'viewport'
		}),
		children
	);
export const Html = ({ children, ...props }: HTMLAttributes<HTMLHtmlElement>) =>
	createElement('html', props, children);
export const Main = () => {
	const page = useContext(DocumentMain);

	return createElement('div', { id: '__next' }, page);
};
export const NextScript = () => null;

/** Next's default `Document`, also the base class of a custom one. */
export default class Document<Props = Record<string, unknown>> {
	static getInitialProps = async (
		_context: DocumentContext
	): Promise<DocumentInitialProps> => ({});
	declare props: Props;
	render() {
		// A subclass's `render()` may return any node, as in Next.
		const tree: ReactNode = createElement(
			Html,
			null,
			createElement(Head),
			createElement(
				'body',
				null,
				createElement(Main),
				createElement(NextScript)
			)
		);

		return tree;
	}
}

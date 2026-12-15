/* Shared by the React Server Components build pass and page handler. */
/** Where the browser posts a server action's arguments. */
export const REACT_SERVER_ACTION_PATH = '/__absolute/action';
/** Manifest key of the react-server bundle that holds every server
 *  action by id, for the action endpoint. */
export const REACT_SERVER_ACTIONS_MANIFEST_KEY = 'ReactServerActions';
/** Manifest key of the browser entry that hydrates every RSC page. */
export const REACT_SERVER_CLIENT_MANIFEST_KEY = 'ReactServerClient';
/** Set by a page rendered after a form posted without JavaScript: its
 *  Flight root then holds the page and the action's form state. */
export const REACT_SERVER_FORM_STATE_GLOBAL = '__absoluteReactServerFormState';
/** The Flight root's keys when it carries a form state. */
export const REACT_SERVER_FORM_STATE_KEY = 'absolute:formState';
export const REACT_SERVER_FORM_STATE_PAGE_KEY = 'absolute:page';
/** `asset(manifest, '<Page>RSC')` names a page's react-server bundle. A
 *  page whose name already ends in RSC is not suffixed twice. */
export const REACT_SERVER_PAGE_MANIFEST_SUFFIX = 'RSC';
/** Global array the inline Flight payload scripts push into. */
export const REACT_SERVER_PAYLOAD_GLOBAL = '__absoluteReactServerPayload';
/** Manifest key of the server bundle that renders Flight to HTML. */
export const REACT_SERVER_RENDERER_MANIFEST_KEY = 'ReactServerRenderer';
/** Written next to the react-server page bundles: where the SSR renderer and
 *  the hydration entry of the same build live. */
export const REACT_SERVER_RUNTIME_FILE = 'react-server-runtime.json';
/** What REACT_SERVER_RUNTIME_FILE holds. */
export type ReactServerRuntimeFile = {
	/** URL of the hydration entry. */
	client: string;
	/** The SSR renderer, relative to the runtime file. */
	ssr: string;
	/** By page bundle file name: the stylesheet URLs the page links in
	 *  `<head>`, in import order. Absent from builds before RSC CSS. */
	styles?: Record<string, string[]>;
};
/** Prefix of the manifest keys of RSC stylesheet assets. */
export const REACT_SERVER_STYLE_MANIFEST_PREFIX = 'ReactServerCSS:';

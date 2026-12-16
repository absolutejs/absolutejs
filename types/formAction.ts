import type { ElysiaStatus, MacroTypeLambda, UnwrapSchema } from 'elysia';
import type { TObject, TUnsafe } from 'typebox';

/**
 * Public type surface for form actions: the `form` route option on the
 * server, `createFormActionClient` / `useFormAction` / `enhanceForms` in
 * the browser. Browser code imports these types only, so a page can type
 * its form against the server's routes with
 * `import type { server } from '../../server'` and never pull server code
 * into its bundle.
 */

/** Field name → message, one message per field. */
export type ActionFieldErrors<Fields extends string = string> = Partial<
	Record<Fields, string>
>;

/** What the user typed, echoed back after a submission without
 *  JavaScript failed, so the form can be refilled. Files and fields whose
 *  name looks secret (password, token, card…) are never echoed. */
export type ActionFormValues<Fields extends string = string> = Partial<
	Record<Fields, string | string[]>
>;

export type ActionIdleState = { status: 'idle' };

/** What a form binding (`useFormAction`, Svelte's `formAction`) posts
 *  to: a `form` route's path, or a converted Next.js server action (the
 *  stand-in a `.action` module exports), whose result is then the
 *  binding's `data`. */
export type FormBindingTarget =
	string | (((...args: never[]) => unknown) & { readonly path: string });

/** A binding's `data`: the server action's result for an action, else
 *  the `Data` the caller named. */
export type FormBindingData<Target, Data> = Target extends string
	? Data
	: Target extends (...args: never[]) => infer Result
		? Awaited<Result>
		: Data;

/** Options every framework's form-action binding takes in the browser.
 *  Distinct from `FormActionOptions`, which is the server's `form` route
 *  option. */
export type FormActionBindingOptions<Data = unknown> = {
	/** The result a submission without JavaScript left for this page:
	 *  `getActionState(path)` in the route, handed down as a prop. It
	 *  arrives through a cookie and props, so any action state is
	 *  accepted; the binding's type parameters type it. */
	initialState?: ActionState | null;
	/** What happens to the page once the action succeeds without
	 *  redirecting. Left out, the page's data is refreshed if the page
	 *  can be kept as it is — this binding's own `data` and success
	 *  state included — and is otherwise left alone. `true` refreshes
	 *  at any cost (`invalidate()`), which on a page that cannot be
	 *  refreshed in place mounts it again. `false` never refreshes. */
	invalidate?: boolean;
	/** What to show as `data` while the submission is in flight, derived
	 *  from what is being sent. Called once per submission, before the
	 *  request starts; the real result replaces it, and a failure clears
	 *  it so `errors` are what the form shows.
	 *
	 *  `pending` is what says the value is provisional, so treat `data`
	 *  as confirmed only when `pending` is false. A mapper that throws is
	 *  reported to the console and the submission continues without a
	 *  provisional value: it decorates the wait, and the form still has
	 *  work to do. */
	optimistic?(body: FormData): Data;
	/** Clear the form's fields after a successful submission that doesn't
	 *  redirect. Default true. */
	resetOnSuccess?: boolean;
};

/** What `$formAction(path)` reads as in a Svelte template. */
export type SvelteFormActionValue<
	Data = unknown,
	Fields extends string = string
> = {
	/** The handler's return value, after a successful submission. */
	data: Data | undefined;
	errors: ActionFieldErrors<Fields>;
	/** A message for the whole form, when the action set one. */
	message: string | undefined;
	pending: boolean;
	state: ActionState<Data, Fields>;
	/** What the user typed, after a submission without JavaScript failed. */
	values: ActionFormValues<Fields>;
};

export type ActionSuccessState<Data = unknown> = {
	status: 'success';
	/** The handler's return value. Undefined after a submission without
	 *  JavaScript when the value didn't fit the result cookie (~3.5 KB). */
	data?: Data;
	/** Where the browser goes next, when the action sets `redirect`. */
	redirect?: string;
};

export type ActionErrorState<Fields extends string = string> = {
	status: 'error';
	errors: ActionFieldErrors<Fields>;
	/** A message for the whole form (`fail(errors, message)`, or a
	 *  network / server failure seen by the browser helpers). */
	message?: string;
	values?: ActionFormValues<Fields>;
};

/** What a submission produces. */
export type ActionResult<Data = unknown, Fields extends string = string> =
	ActionErrorState<Fields> | ActionSuccessState<Data>;

/** A form's state: idle until the first submission. */
export type ActionState<Data = unknown, Fields extends string = string> =
	ActionIdleState | ActionResult<Data, Fields>;

/* ---------------------------------------------------------------- *
 * The `form` route option (server)
 * ---------------------------------------------------------------- */

export type ActionCsrfOptions = {
	/** Also require a signed token: the `absolute_csrf` cookie plus a
	 *  matching `_csrf` field or `x-absolute-csrf` header. Off by default,
	 *  because the header check above already covers every browser that
	 *  sends `Sec-Fetch-Site` or `Origin`. Turn it on where those cannot
	 *  be trusted — a proxy that strips them, or an untrusted subdomain of
	 *  the same site — and set `ABSOLUTE_SECRET` in production.
	 *
	 *  The four browser bindings add the field automatically; a
	 *  hand-written form needs `csrfField()` in it. */
	token?: boolean;
	/** Origins (scheme://host[:port]) allowed to post besides the page's
	 *  own, e.g. a separate front-end domain. */
	trustedOrigins?: readonly string[];
};

/* Method syntax keeps these callbacks bivariant, so an app can annotate
 * `data` / `result` with its handler's real type (the option is typed
 * before the handler, so it can't infer it). */
type RedirectTarget = {
	target(data: unknown): string | undefined;
}['target'];

/** `form: { body, …options }`: the schema plus the action's options. */
export type FormActionOptions<Schema extends TObject = TObject> = {
	/** The form's fields (an Elysia `t.Object`). Field names are the keys;
	 *  add `error: 'message'` to a property for a friendlier message than
	 *  the validator's. */
	body: Schema;
	/** Cross-origin protection: requests whose `Sec-Fetch-Site` / `Origin`
	 *  say another site sent them get 403. Default on; `false` turns it
	 *  off (for an API meant to be called from other sites). */
	csrf?: ActionCsrfOptions | false;
	/** HTMX requests only: the HTML fragment to swap in for a result
	 *  (answered with 200, which HTMX swaps by default). Return undefined
	 *  to fall back to the no-JavaScript behaviour (`HX-Redirect`).
	 *  `result.data` is the handler's return value; annotate the parameter
	 *  (`(result: ActionResult<{ email: string }>) => …`) to type it. */
	htmx?(
		result: ActionResult,
		request: Request
	): string | undefined | Promise<string | undefined>;
	/** Bytes; requests that declare a larger body get 413 before it is
	 *  read. Default 10 MiB. */
	maxBodySize?: number;
	/** Echo what the user typed back to the page after a failed
	 *  submission without JavaScript (files and secret-looking fields are
	 *  never echoed). Default true. */
	preserveValues?: boolean;
	/** Where to send the browser after success. Default: back to the page
	 *  the form was on. A function gets the handler's return value, and
	 *  returning undefined from it means that default. */
	redirect?: string | RedirectTarget;
};

/** The `form` route option: the schema alone, or `{ body, …options }`. */
export type FormActionValue = TObject | FormActionOptions;

/** The schema a `form` value carries.
 *
 *  Read through `keyof` and an indexed access, never an object pattern
 *  (`Value extends { body: infer Schema }`): when the route's hook also
 *  has a callback that reads the context (`beforeHandle: ({ user }) => …`),
 *  TypeScript resolves the macro's types while it is still inferring the
 *  hook object, and an object pattern against `{ body, redirect, … }`
 *  then settles on its false branch for good (the body became `never`).
 *  Key and property lookups are re-read once the hook is inferred. */
export type FormActionSchemaOf<Value> = 'body' extends keyof Value
	? Extract<Value['body' & keyof Value], TObject>
	: Extract<Value, TObject>;

/** The field names of a `form` value's schema. */
export type FormActionFieldsOfValue<Value> = Extract<
	keyof UnwrapSchema<FormActionSchemaOf<Value>>,
	string
>;

/** A `form` route's 422 body: the field errors, one message per field.
 *  Both `fail(...)` and a submission that fails validation answer it. */
export type FormActionFailure<Fields extends string = string> = {
	errors: ActionFieldErrors<Fields>;
	message?: string;
	status: 'error';
};

/** What a `form` route's handler gets besides the usual context. */
export type FormActionContext<Value> = {
	/** Answer with field errors (and an optional form-level message)
	 *  instead of a result: a 422 with the field errors. */
	fail: (
		errors: ActionFieldErrors<FormActionFieldsOfValue<Value>>,
		message?: string
	) => ElysiaStatus<422, FormActionFailure<FormActionFieldsOfValue<Value>>>;
};

/** What the `form` macro's hooks read from Elysia's context. Named, so
 *  the macro's published type stays small and stable. */
export type FormActionHookContext = {
	body?: unknown;
	request: Request;
	route?: string;
	set: { status?: number | string };
};

export type FormActionErrorContext = FormActionHookContext & {
	error: unknown;
};

export type FormActionResponseContext = FormActionHookContext & {
	responseValue: unknown;
};

/** Marks a route as a form action on its Eden type (`meta`), which is
 *  how `createFormActionClient` finds the app's form routes. */
export type FormActionRouteMeta = { absoluteFormAction: true };

/** The `form` macro's per-route types: `body` and `fail` from the
 *  schema, and a 422 that is only the field-error shape. */
// Elysia's macro type lambdas read `this`, which only an interface has.
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
export interface FormActionMacroType extends MacroTypeLambda {
	body: FormActionSchemaOf<this['input']>;
	output: FormActionContext<this['input']>;
	response: FormActionResponse<this['input']>;
}

/** The `form` route's response schema as Eden sees it: 422 is the field
 *  errors (Elysia's built-in validation body is never sent; the route's
 *  error hook answers validation failures with this shape).
 *
 *  Only a declared 422 replaces Elysia's `ValidationProblem` in Eden, and
 *  Elysia checks a route's own hooks and `status()` against the statuses
 *  it declares, so the route's `beforeHandle` may answer 422 (`fail`)
 *  and the statuses the route adds to its `response` (`response: { 401:
 *  t.String() }`, merged with this), or return an `HTTPError`. A map
 *  Elysia would leave open (optional or indexed keys) counts as no
 *  declaration, and the 422 becomes a union with `ValidationProblem`. */
export type FormActionResponse<Value> = {
	422: TUnsafe<FormActionFailure<FormActionFieldsOfValue<Value>>>;
};

/* ---------------------------------------------------------------- *
 * Addressing a form route by path (createFormActionClient)
 * ---------------------------------------------------------------- */

type RouteLeaf = {
	headers: unknown;
	params: unknown;
	query: unknown;
	response: unknown;
};
type FormRouteLeaf = RouteLeaf & { meta: FormActionRouteMeta };
type MaxRouteDepth = 16;

type FormPathsIn<
	Routes,
	Prefix extends string,
	Depth extends 1[]
> = Depth['length'] extends MaxRouteDepth
	? never
	: {
			[Key in keyof Routes & string]: Key extends 'post'
				? Routes[Key] extends FormRouteLeaf
					? Prefix extends ''
						? '/'
						: Prefix
					: never
				: Routes[Key] extends RouteLeaf
					? never
					: FormPathsIn<
							Routes[Key],
							`${Prefix}/${Key}`,
							[...Depth, 1]
						>;
		}[keyof Routes & string];

type PathSegments<Path extends string> = Path extends `/${infer Rest}`
	? PathSegments<Rest>
	: Path extends ''
		? []
		: Path extends `${infer Head}/${infer Rest}`
			? [Head, ...PathSegments<Rest>]
			: [Path];

type RoutesAt<Routes, Segments> = Segments extends [
	infer Head extends string,
	...infer Rest
]
	? RoutesAt<Routes[Head & keyof Routes], Rest>
	: Routes;

type RoutesOf<App> = App extends { '~Routes': infer Routes } ? Routes : never;

type FormRouteAt<App, Path extends string> =
	RoutesAt<RoutesOf<App>, PathSegments<Path>> extends {
		post: infer Route;
	}
		? Route
		: never;

/** Every path in `App` (`typeof server`) served by a `form` route. */
export type FormActionPaths<App> = FormPathsIn<RoutesOf<App>, '', []>;

/** What the `form` route at `Path` answers on success (its handler's
 *  return value). */
export type FormActionDataOf<App, Path extends string> =
	FormRouteAt<App, Path> extends { response: { 200: infer Data } }
		? Data
		: unknown;

/** The field names of the `form` route at `Path`. */
export type FormActionFieldsOf<App, Path extends string> =
	FormRouteAt<App, Path> extends { body: infer Body }
		? Extract<keyof Body, string>
		: string;

export type FormActionResultOf<App, Path extends string> = ActionResult<
	FormActionDataOf<App, Path>,
	FormActionFieldsOf<App, Path>
>;

export type FormActionStateOf<App, Path extends string> = ActionState<
	FormActionDataOf<App, Path>,
	FormActionFieldsOf<App, Path>
>;

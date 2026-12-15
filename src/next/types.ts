/* Next's types, for code that imports them from `next` (now
 * `@absolutejs/absolute/next`). Shaped like Next's, over the adapters'
 * own request and response (nodeShims.ts). */

import type { ComponentType, ReactNode } from 'react';
import type {
	createNextApiResponse,
	createNextRequest,
	createNextResponse
} from './nodeShims';
import type { NextParams } from './route';

type Query = Record<string, string | string[]>;
type Redirect = {
	basePath?: false;
	destination: string;
	permanent?: boolean;
	statusCode?: number;
};

/* Next types the parsed body as `any`; here it is `unknown` until a
 * handler names it (`NextApiRequest<{ name: string }>`). */
export type NextApiRequest<Body = unknown> = ReturnType<
	typeof createNextRequest
> & { body: Body };
export type NextApiResponse<Data = unknown> = ReturnType<
	typeof createNextApiResponse
>['res'] & {
	json: (value: Data) => NextApiResponse<Data>;
};
export type NextApiHandler<Data = unknown> = (
	req: NextApiRequest,
	res: NextApiResponse<Data>
) => unknown;

export type GetServerSidePropsContext<Params extends NextParams = NextParams> =
	{
		locale?: string;
		params?: Params;
		query: Query;
		req: ReturnType<typeof createNextRequest>;
		res: ReturnType<typeof createNextResponse>;
		resolvedUrl: string;
	};
export type GetServerSidePropsResult<Props> =
	| { notFound: true }
	| { props: Props | Promise<Props> }
	| { redirect: Redirect };
export type GetServerSideProps<
	Props extends object = Record<string, unknown>,
	Params extends NextParams = NextParams
> = (
	context: GetServerSidePropsContext<Params>
) => Promise<GetServerSidePropsResult<Props>>;

export type GetStaticPropsContext<Params extends NextParams = NextParams> = {
	locale?: string;
	params?: Params;
	preview?: boolean;
};
export type GetStaticPropsResult<Props> =
	| { notFound: true; revalidate?: number | boolean }
	| { props: Props; revalidate?: number | boolean }
	| { redirect: Redirect; revalidate?: number | boolean };
export type GetStaticProps<
	Props extends object = Record<string, unknown>,
	Params extends NextParams = NextParams
> = (
	context: GetStaticPropsContext<Params>
) => Promise<GetStaticPropsResult<Props>> | GetStaticPropsResult<Props>;

export type GetStaticPathsResult<Params extends NextParams = NextParams> = {
	fallback: boolean | 'blocking';
	paths: Array<string | { locale?: string; params: Params }>;
};
export type GetStaticPaths<Params extends NextParams = NextParams> = (context: {
	defaultLocale?: string;
	locales?: string[];
}) => Promise<GetStaticPathsResult<Params>> | GetStaticPathsResult<Params>;

type PropsOf<Result> = Result extends { props: infer Props }
	? Awaited<Props>
	: never;
export type InferGetStaticPropsType<Fn extends (...args: never[]) => unknown> =
	PropsOf<Awaited<ReturnType<Fn>>>;
export type InferGetServerSidePropsType<
	Fn extends (...args: never[]) => unknown
> = PropsOf<Awaited<ReturnType<Fn>>>;

export type NextPage<Props = Record<string, unknown>> = ComponentType<Props> & {
	getLayout?: (page: ReactNode) => ReactNode;
};

/** The App Router's `metadata` export. */
export type Metadata = {
	alternates?: Record<string, unknown>;
	description?: string | null;
	icons?: unknown;
	keywords?: string | string[] | null;
	openGraph?: Record<string, unknown> | null;
	robots?: string | Record<string, unknown> | null;
	title?:
		| string
		| { absolute?: string; default?: string; template?: string }
		| null;
	twitter?: Record<string, unknown> | null;
	[key: string]: unknown;
};
export type Viewport = Record<string, unknown>;

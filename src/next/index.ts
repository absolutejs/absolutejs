/* `@absolutejs/absolute/next`: the server half of running a converted
 * Next.js app (docs/NEXTJS_MIGRATION_PLAN.md). Data functions and API
 * routes run unchanged through these adapters. The hooks are in
 * `@absolutejs/absolute/next/router` and `/next/navigation`. */

export { nextApiRoute } from './api';
export {
	fromGetServerSideProps,
	fromGetStaticPaths,
	fromGetStaticProps,
	nextRouteLoad
} from './data';
export {
	NEXT_ROUTE_PROP,
	toNextParams,
	type NextParams,
	type NextRouteInfo,
	type NextRouteProp
} from './route';
export { nextCapture, nextServerActions } from './serverActions';
export type * from './types';
export {
	fromGenerateStaticParams,
	fromNextMetadata,
	nextAppLoad,
	nextRouteHandler,
	nextServerOnlyLoad,
	toRouteMetadata,
	type NextAppPageProps,
	type NextLoadedProps
} from './appRouter';

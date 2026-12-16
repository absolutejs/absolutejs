/** The app whose routes type `route()` and every framework's `Link`.
 *
 *  Elysia's app type already holds every route it registers, with group,
 *  `prefix` and plugin paths applied: it is what Eden reads. Pointing this
 *  interface at the app is all the route map needs to know every page,
 *  not only file routes.
 *
 *  `absolute dev`, `absolute build` and `absolute typecheck` write it into
 *  `.absolutejs/types/routes.d.ts` when the server entry exports its app.
 *  An app that is not exported, or lives elsewhere, declares it once:
 *
 *  ```ts
 *  declare module '@absolutejs/absolute' {
 *    interface AbsoluteRegister {
 *      app: typeof server;
 *    }
 *  }
 *  ```
 *
 *  Every member is an app, and the routes of all of them are typed: the
 *  generated declaration registers each project's app under its own key,
 *  so a program holding several projects sees every project's routes.
 *
 *  An app annotated `AnyElysia` has no routes in its type, so nothing can
 *  be learned from it. */
export interface AbsoluteRegister {}

import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "A production build of an app with `mobile` configured used to import the built server to list its page routes. That ran everything the app does at startup, so an app whose database client or migrations run at import could not build without its runtime secrets (`DATABASE_URL is not set`), which a hosting build container deliberately does not have. The build now reads the routes, the app's export name, and whether Auth's OIDC and push routes are mounted from the server's source, following the Elysia chain from the entry's export, and runs none of the app. When the source cannot settle a page route (a conditional mount, a prefix from the environment), the build starts the server as before, and a failure there names the line that could not be read, the cause, and both fixes. Deep-link association identities are required only when `mobile.deepLinks` sets `hosts`, `apple` or `android`. The package now ships the release-readiness and push shell modules, whose absence stopped every installed Capacitor app's build after the route capture. Every requirement is now checked before anything is built and reported in one error with its fix: capability packages, Auth's OIDC provider, push, deep-link identities, the entry route, the update registry, Sync schema metadata and Expo native routes. `absolute mobile check [server-entry]` runs the same check without building, `--json` prints it for tools, and it exits 1 when a build would fail.",
	kind: 'fixed',
	summary:
		'Apps with mobile enabled build without their runtime secrets, and `absolute mobile check` lists every unmet mobile requirement at once',
	symbols: [
		'AbsoluteMobileBuildReleaseOptions',
		'FinalizeAbsoluteMobileBuildOptions',
		'createAbsoluteMobileRouteMetadataPlugin'
	]
};

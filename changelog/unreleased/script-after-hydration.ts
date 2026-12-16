import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "On a React page that hydrates, `<Script strategy=\"afterInteractive\">` (the default) rendered a live `defer` tag in place, so it ran before hydration. A third-party snippet that inserts its own script before the document's first `<script>` (Meta's pixel, Hotjar, the old Google Analytics tag) then put that script inside React's tree: hydration claimed the foreign element, failed on the tag left over (React error 418), rendered the page again on the client and ran the script a second time. The tag now renders inert on the server as well as the client and runs after hydration, which is when Next.js runs it. `beforeInteractive` stays live, and a page that never hydrates (`client = 'none'`) keeps the live tag. Vue, Svelte and Angular already render scripts into the head, out of the hydrated tree.",
	kind: 'fixed',
	summary:
		'React `<Script>` runs `afterInteractive` scripts after hydration, so a tag that inserts scripts no longer breaks it'
};

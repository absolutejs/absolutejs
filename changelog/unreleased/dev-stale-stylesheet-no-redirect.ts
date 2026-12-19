import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Under `absolute dev`, a stylesheet asked for by a hash an edit has since replaced is served as the current build of it, under the name asked for, instead of a redirect to the new name. A server that reads `asset(manifest, 'StylesCSS')` once at startup links the boot hash on every page it renders, so after the first stylesheet edit every page load asked for a file the rebuild had removed. The redirect covered that only where the browser reached the dev server directly: a proxy that refuses to pass a project's redirect on (Studio's preview answers one with a 502) left the whole page unstyled until the dev server restarted. The current build is also preferred over the old file while it is still on disk, so a page load during a rebuild no longer gets the stale rules. Separately, a stylesheet a component imported and that was then deleted now leaves the page: the dev server answers it with 404 instead of a 500, and the HMR client drops its `<style>`, so the deleted rules stop applying and later stylesheet updates no longer all report failed.",
	kind: 'fixed',
	summary:
		'Dev pages that link a stylesheet by its startup hash stay styled behind proxies; a deleted imported stylesheet leaves the page'
};

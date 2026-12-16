import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "A React island rendered on the server had every leading `<script>` and `<style>` stripped from its markup, meant for the resources React hoists to the head. An island whose first child was its own inline script (a theme switcher's no-flash script) or a plain `<style>` lost it, so the island's markup differed from what it rendered in the browser and hydration failed (React error 418). Only what React hoists is stripped now: `<script async src>`, a `<style>` with `data-precedence`, and leading `<link>`, `<meta>` and `<title>` tags.",
	kind: 'fixed',
	summary:
		'A React island keeps an inline script or style it renders first, instead of failing to hydrate'
};

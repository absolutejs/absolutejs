import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "A converted Next.js app keeps its Next.js libraries (`@prismicio/next`, `next-seo` and the like), and those import `next/router`, `next/link` and the rest themselves. The converter rewrites only the app's own imports, so the libraries reached Next's real modules, where `useRouter()` is `null` outside Next, and pages threw `null is not an object (evaluating 'router.basePath')`. When the project no longer depends on `next`, builds now point a dependency's `next/*` imports at the framework's counterparts. New entries give those the shapes Next's modules have: `@absolutejs/absolute/next/link` (the prefetching `Link`, taking Next's `href`/`as` objects and `prefetch={false}`), `next/image`, `next/script` and `next/head` (children render in place; React 19 hoists them into the head). An API route's `req` is a Node readable stream (already ended, its body in `req.body`, as Next's is after its body parser), since libraries tell a Node request from a Fetch one that way: graphql-yoga called `req.headers.get()` on the plain object and every request failed. Separately, `rehackt` (how Apollo Client loads React) resolved to React's file by absolute path, which slipped past the browser build's `react` external and bundled a second React, so every Apollo hook threw \"Cannot read properties of null (reading 'useContext')\"; it now stays external.",
	kind: 'fixed',
	summary:
		"Next.js libraries in a converted app use the framework's `next/*` modules; Apollo no longer bundles a second React"
};

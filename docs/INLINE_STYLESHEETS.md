# Inlining small stylesheets

```ts
// absolute.config.ts
export default defineConfig({
	// ...
	inlineStylesheets: true // or { maxBytes: 8_192 }
});
```

With this on, a production server puts each small stylesheet the build produced straight into the page as a `<style>`, so a first visit can paint without waiting for a second request. It is off by default. The CSS is then sent with every page instead of being cached once, so it pays off for stylesheets of a few kilobytes and not for large ones.

## What is inlined

A `<link rel="stylesheet">` in the page's `<head>` whose `href` is a file in the build directory no larger than `maxBytes` (16 KB by default). It works the same for React, Svelte, Vue, Angular, HTML and HTMX pages, streamed or not, and a pre-rendered page is stored with its styles already inlined.

These links are left alone:

- a stylesheet on another origin (a font service, a CDN);
- a link with `integrity`, since the browser could no longer check it;
- a link with `disabled`, `precedence` (React manages those itself) or any `data-` attribute (the framework's island stylesheets, which its loader finds by that attribute);
- a stylesheet containing `@import` or the text `</style`;
- a link in the `<body>`, which doesn't block the first paint the same way.

Relative `url()`s in the CSS are rewritten against the stylesheet's own address, so fonts and images still resolve. With a Content Security Policy nonce, the `<style>` carries the nonce.

## What the page looks like

```html
<style>/* the stylesheet */</style>
<link media="not all" rel="stylesheet" href="/indexes/page.abc123.css">
```

The `<style>` goes where the link was, so the cascade order doesn't change. The link stays, switched off by a media query that never matches. A React page hydrates its whole document and expects the element it rendered there. Replacing it outright would be a hydration error, and React would re-render the page on the client. The browser still fetches the switched-off file, but at low priority and without holding up the paint, so later pages find it in the cache. Svelte's head hydration takes the `<style>` in place of the link and removes the link; the rules still apply.

Development keeps the links, because HMR swaps a stylesheet by finding its `<link>`.

## CSS-in-JS

CSS-in-JS libraries don't produce a stylesheet in the build, so this option doesn't affect them. Whether one renders its styles on the server depends on how it collects them:

- Libraries that write their `<style>` tags into the rendered output as they go work with streamed React pages. Emotion's `@emotion/react` and `@emotion/styled` do this by default with React 18 and later.
- Libraries that collect styles during the render and need them put into the `<head>` afterwards, like styled-components with its `ServerStyleSheet`, need a hook around the render. AbsoluteJS's React page handler doesn't have one yet, so their styles appear only once the page's JavaScript runs.

`tests/unit/react/cssInJsSsr.test.tsx` checks both of these against the real libraries.

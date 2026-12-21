# Angular `$localize`

`angular.localize` translates Angular's own i18n (`i18n` attributes in templates, `$localize` in code) for each request's locale, from one build.

## Setup

Install Angular's localize package:

```bash
bun add @angular/localize
```

Give each locale a translation file, from the project's root:

```ts
// absolute.config.ts
export default defineConfig({
	angular: {
		localize: {
			translations: {
				de: './locale/messages.de.xlf',
				fr: './locale/messages.fr.json'
			}
		}
	},
	angularDirectory: './angular',
	i18n: { defaultLocale: 'en', locales: ['en', 'fr', 'de'] }
});
```

Mark text the way Angular does:

```ts
/// <reference types="@angular/localize" />
const title = $localize`:@@title:Welcome`;

@Component({
	template: `<h1 i18n="@@greeting">Hello world</h1>`
})
```

The i18n plugin (`i18nPlugin`) picks each request's locale. Without the plugin, every request renders in the source locale.

## Options

| Key | Default | |
| --- | --- | --- |
| `translations` | required | A translation file per locale. Angular's own tools read it: XLIFF 1.2 or 2.0, XMB/XTB, JSON or ARB. The keys are the locale codes the i18n plugin gives requests. |
| `sourceLocale` | `i18n.defaultLocale`, else `'en-US'` | The locale the templates are written in. |
| `missingTranslation` | `'warning'` | What happens when a message has no translation. `'warning'` logs a count per locale and renders the source text. `'error'` fails the build. `'ignore'` says nothing. |

The request's locale is chosen in this order:
1. The exact locale.
2. Its language alone, so `fr-CA` finds `fr`.
3. The source locale.

## Extracting messages

```bash
absolute i18n extract --angular
```

The command writes every message in the app's Angular pages to a translation file, with the ids Angular's compiler gives them, then lists the messages each locale in `translations` doesn't translate yet. Like the catalog extract, the list is a to-do list, not a gate: the command exits 0.

| Flag | Default | |
| --- | --- | --- |
| `--format` | `xlf` | `xlf` (XLIFF 1.2), `xlf2` (XLIFF 2.0), `xmb`, `json` or `arb`. |
| `--out` | `messages.<ext>`, beside the first translation file, else at the project's root | Where to write the file. |
| `--json` | off | Print the report as JSON: the output path, the message count, and each locale's missing ids. |
| `--config` | `absolute.config.ts` | The config to read. |

A message's id comes from Angular's compiler, so the command runs a production build first, into `.absolutejs/i18n-extract`, and removes it afterwards. That's the same approach as `ng extract-i18n`. A message in a component that several pages share is written once.

The file has no source locations. Angular's compile step writes no source map, so a location would point into the deleted build instead of the template.

## How it works

Angular translates each component's text once per process. The first render caches it, and every later render reuses it. A server that looked up translations per request would serve the first request's locale to everyone after it.

So the server never translates at request time:

- **The build** writes one copy of each Angular page's server module per locale, beside the original. Angular's post-bundle translator (`@angular/localize/tools`, the step Angular CLI runs after bundling) puts the translated text into each copy. Each copy has its own components, and contains no `$localize` calls.
- **A request** renders from its locale's copy. Requests in different locales at the same moment each get their own text.
- **The browser** loads the same bundle for every locale. The page carries a JSON script with the translations of the messages that page uses. `@absolutejs/absolute/angular/localize`, which the generated index imports before the page module, loads them before any component renders. Module-level `$localize` is translated too.
- **Hydration** includes `withI18nSupport()`, so `i18n` blocks hydrate instead of rendering again.

## Dev

Dev compiles templates when they first render. It writes a locale's copy the first time a request asks for that locale. It writes the copy again after the page or that locale's translation file changes.

On the server, `$localize` translates by the request's locale. That's safe because each copy renders only for its own locale. The browser receives the locale's whole translation file, because which messages a page uses isn't known ahead of time.

## Limits

- **Switching locale reloads the page.** A document can't change locale in place, because Angular keeps each component's text for the life of the document. A navigation to a page in another locale reloads it, and the server renders it in full.
- **Angular islands** embedded in pages of other frameworks aren't translated yet.

# Lint conformance backlog

**Closed.** `bun run lint` (`absolute eslint`, plugin `eslint-plugin-absolute@0.17.1`) reports 0 errors, and CI's format-and-lint job fails a pull request on any error. What remains are warnings, which do not fail a run.

## How it got here

- Start: 1,613 errors and 252 warnings. Lint was not part of the release pipeline then, so errors piled up once the ruleset was tightened.
- A mechanical `eslint --fix` pass took 432 (sorted keys, blank-line padding), followed by rule-by-rule work file by file, with typecheck and build green at each step.
- `src/build/` was out of the lint until beta.358: the old `**/build/**` ignore matched the framework's compilers by their folder name. It is linted now, and so is every other source directory; `eslint.config.mjs` ignores only build output and generated, cached or vendored code.
- Real rule gaps were fixed in the plugin, never worked around here. For example, 0.11.1 let `no-explicit-return-type` keep the annotation a recursive function needs (TS7023).

## Auto-fix and comments

From July 2026 until 0.17.1, the repo pinned `eslint-plugin-absolute@0.11.16`. That version's `sort-exports` fixer rewrote the span from the first export it moved to the last, so every comment between them was dropped or left above the wrong export. The fix came upstream in 0.11.36. The comments lost to it on `main` were found by walking history for exports whose code survived a commit while the comment above them did not, and restored.

Keep the plugin current, and after any `--fix` that reorders code, check that the diff removes no comment lines (`git diff -U0 | grep '^-\s*\(/\*\|\*\|//\)'`).

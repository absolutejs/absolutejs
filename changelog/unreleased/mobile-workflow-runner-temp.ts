import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "The GitHub Actions workflow `absolute mobile ci github` writes no longer names `runner.temp` in a job's `env`. GitHub allows the `runner` context only once a step runs, so it refused the whole file (\"Unrecognized named-value: 'runner'\") before any job started, and no signed build, store delivery or promotion from a generated workflow could run. The paths `ABSOLUTE_ANDROID_KEYSTORE_PATH`, `GOOGLE_APPLICATION_CREDENTIALS` and `APP_STORE_CONNECT_PRIVATE_KEY_PATH` keep their names and locations under the runner's temporary directory; each job's first step now exports them through `$GITHUB_ENV`, so every later step and `mobile.release.ts` see them as before. Regenerate an existing workflow with `absolute mobile ci github` (add `--publish` if it publishes).",
	kind: 'fixed',
	summary:
		'Generated mobile release workflows are accepted by GitHub: no `runner.temp` in job-level env'
};

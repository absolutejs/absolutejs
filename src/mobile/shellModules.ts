/** The browser modules a generated mobile shell imports by path. Each is
 * emitted on its own into `dist/mobile`; the package build and the resolver in
 * capacitorBundle.ts share this list, so one cannot name a module the other
 * does not ship. */
export const ABSOLUTE_MOBILE_SHELL_MODULES = [
	'shellAuth',
	'shellBootstrap',
	'shellExpoAuth',
	'shellExpoDevices',
	'shellExpoSync',
	'shellPush',
	'shellReleaseReadiness',
	'shellSync',
	'shellUpdate'
] as const;

export type AbsoluteMobileShellModule =
	(typeof ABSOLUTE_MOBILE_SHELL_MODULES)[number];

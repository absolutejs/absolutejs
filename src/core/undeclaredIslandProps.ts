import { isProductionRuntime } from '../utils/runtimeMode';

/* An island prop the component does not declare goes nowhere useful: an
 * Angular island never receives it, and a Vue island passes it on as an
 * HTML attribute of its root element. Types catch it where the registry is
 * declared (types/islandRegistration.ts); this catches it everywhere else
 * — an undeclared registry, props built at runtime, an `<absolute-island>`
 * in plain HTML. Development only: production pays nothing for it. */

const warned = new Set<string>();

type UndeclaredIslandPropsInput = {
	component: string;
	declared: ReadonlySet<string>;
	framework: 'angular' | 'vue';
	/** Names that are not props but are fine to pass (Vue's `class`). */
	ignored?: (name: string) => boolean;
	props: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	(typeof value === 'object' || typeof value === 'function') &&
	value !== null;

/** Vue matches `user-id` to a declared `userId`. */
const camelize = (name: string) =>
	name.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase());

const collectVueProps = (options: unknown, into: Set<string>) => {
	if (!isRecord(options)) return;
	const { extends: base, mixins, props } = options;
	if (Array.isArray(props))
		props.forEach((name) => {
			if (typeof name === 'string') into.add(camelize(name));
		});
	else if (isRecord(props))
		Object.keys(props).forEach((name) => into.add(camelize(name)));
	collectVueProps(base, into);
	if (Array.isArray(mixins))
		mixins.forEach((mixin) => collectVueProps(mixin, into));
};

const VUE_PASSTHROUGH = new Set(['class', 'key', 'ref', 'style']);

/** The props a Vue component declares, camelCased as Vue matches them, or
 *  `undefined` when they cannot be known before it loads (an async
 *  component). */
export const declaredVueProps = (component: unknown) => {
	if (isRecord(component) && '__asyncLoader' in component) return undefined;
	const declared = new Set<string>();
	collectVueProps(component, declared);

	return declared;
};

/** Vue names an island may pass without declaring them. */
export const isVuePassthrough = (name: string) =>
	VUE_PASSTHROUGH.has(name) || /^on[A-Z]/.test(name);

/** Vue matches `user-id` to a declared `userId`. */
export const vuePropName = (name: string) => camelize(name);

/** Warns, once per island and set of names, about the props `component`
 *  was given that it does not declare. */
export const warnUndeclaredIslandProps = ({
	component,
	declared,
	framework,
	ignored,
	props
}: UndeclaredIslandPropsInput) => {
	if (isProductionRuntime()) return;
	const undeclared = Object.keys(props).filter(
		(name) => !declared.has(name) && !(ignored?.(name) ?? false)
	);
	if (undeclared.length === 0) return;
	const key = `${framework}:${component}:${undeclared.join(',')}`;
	if (warned.has(key)) return;
	warned.add(key);
	const names = undeclared.map((name) => `"${name}"`).join(', ');
	const outcome =
		framework === 'angular'
			? `${undeclared.length === 1 ? 'it is' : 'they are'} ignored`
			: `${undeclared.length === 1 ? 'it becomes an attribute' : 'they become attributes'} of its root element`;
	console.warn(
		`[islands] The ${framework} island "${component}" was given ${names}, which it does not declare as ${framework === 'angular' ? 'an input' : 'a prop'}; ${outcome}. Declare ${undeclared.length === 1 ? 'it' : 'them'} on the component, or stop passing ${undeclared.length === 1 ? 'it' : 'them'}.`
	);
};

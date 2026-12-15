/* Rendering a component that may be a class whose base isn't React's:
 * `class MyApp extends App` and `class MyDocument extends Document`
 * extend this runtime's `App`/`Document`, which only have `render()`. */

import {
	type ComponentType,
	createElement,
	type FunctionComponent,
	type ReactNode
} from 'react';

type RenderProps = Record<string, unknown>;
type PlainClass<Props> = new (props: Props) => {
	props?: unknown;
	render(): ReactNode;
};

/** Any component: a function, a React class, or a class with only `render()`. */
export type Renderable = FunctionComponent<never> | PlainClass<never>;

const isPlainClass = (
	component: Renderable
): component is PlainClass<RenderProps> =>
	typeof component === 'function' &&
	typeof component.prototype?.render === 'function' &&
	component.prototype?.isReactComponent === undefined;

const isReactComponent = (
	component: Renderable
): component is ComponentType<RenderProps> => !isPlainClass(component);

export const renderComponent = (component: Renderable, props: RenderProps) => {
	if (isReactComponent(component)) return createElement(component, props);
	if (!isPlainClass(component)) return null;
	const Rendered = () => {
		const instance = new component(props);
		instance.props = props;

		return instance.render();
	};

	return createElement(Rendered);
};

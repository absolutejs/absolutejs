/* Rendering a component that may be a class whose base isn't React's:
 * `class MyApp extends App` and `class MyDocument extends Document`
 * extend this runtime's `App`/`Document`, which only have `render()`. */

import { type ComponentType, createElement, type ReactNode } from 'react';

export type Renderable = ComponentType<any> | (new (props: any) => { render(): ReactNode });

const isPlainClass = (component: Renderable): component is new (props: any) => { render(): ReactNode } =>
	typeof component === 'function' &&
	typeof component.prototype?.render === 'function' &&
	component.prototype?.isReactComponent === undefined;

export const renderComponent = (component: Renderable, props: Record<string, unknown>) => {
	if (!isPlainClass(component)) return createElement(component as ComponentType<any>, props);
	const Rendered = () => {
		const instance = new component(props);
		(instance as { props?: unknown }).props = props;

		return instance.render();
	};

	return createElement(Rendered);
};

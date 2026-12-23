import { HMR_UPDATE_TIMEOUT_MS } from './constants';

const selector = (element: HTMLElement): string => {
	if (element.id) return `#${CSS.escape(element.id)}`;
	const parent = element.parentElement;
	if (!parent) return element.localName;
	const index = Array.from(parent.children).indexOf(element) + 1;

	return `${selector(parent)} > ${element.localName}:nth-child(${index})`;
};

const field = (element: HTMLElement) =>
	element instanceof HTMLTextAreaElement ||
	element instanceof HTMLInputElement;
const captureFocus = () => {
	const element = document.activeElement;
	if (
		!(element instanceof HTMLElement) ||
		element === document.body ||
		element.matches('input[type=password]')
	)
		return undefined;
	const path = selector(element);
	const start = field(element) ? element.selectionStart : null;
	const end = field(element) ? element.selectionEnd : null;
	const signature = (target: HTMLElement) =>
		['type', 'name', 'placeholder', 'aria-label']
			.map((attr) => target.getAttribute(attr))
			.join('|');
	const original = signature(element);

	return () => {
		const target = document.querySelector<HTMLElement>(path);
		if (!target || signature(target) !== original) return false;
		target.focus({ preventScroll: true });
		if (
			field(target) &&
			start !== null &&
			end !== null &&
			target.selectionStart !== null
		)
			target.setSelectionRange(start, end);

		return document.activeElement === target;
	};
};

let cancel: (() => void) | undefined;
// Capture positions only. Never mirror input contents or dispatch form events.
export const captureVueViewport = () => {
	cancel?.();
	const url = location.href;
	const focus = captureFocus();
	const leftOffset = scrollX;
	const topOffset = scrollY;
	const offsets = Array.from(
		document.querySelectorAll<HTMLElement>(
			'#root, #root *, #absolute-teleports *, [role="dialog"], [role="dialog"] *'
		)
	)
		.filter((element) => element.scrollTop || element.scrollLeft)
		.map((element) => ({
			left: element.scrollLeft,
			path: selector(element),
			top: element.scrollTop
		}));
	const controller = new AbortController();
	const { signal } = controller;
	const stop = () => controller.abort();
	cancel = stop;
	for (const event of [
		'pointerdown',
		'wheel',
		'keydown',
		'touchstart',
		'popstate'
	])
		window.addEventListener(event, stop, {
			capture: true,
			once: true,
			signal
		});
	setTimeout(stop, HMR_UPDATE_TIMEOUT_MS);
	const attempt = () => {
		if (signal.aborted || url !== location.href) return;
		const ready = focus?.() ?? true;
		const scrolled = offsets.every(({ path, top, left }) => {
			const element = document.querySelector<HTMLElement>(path);
			if (!element) return false;
			element.scrollTop = top;
			element.scrollLeft = left;

			return element.scrollTop === top && element.scrollLeft === left;
		});
		if (scrollX !== leftOffset || scrollY !== topOffset)
			window.scrollTo(leftOffset, topOffset);
		if (
			ready &&
			scrolled &&
			scrollY === topOffset &&
			scrollX === leftOffset
		)
			stop();
		else requestAnimationFrame(attempt);
	};

	return attempt;
};

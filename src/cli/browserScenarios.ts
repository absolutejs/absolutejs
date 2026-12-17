import { DoctorError } from '@absolutejs/doctor';
import { isRecord, getRecord } from './config/guards';

export type BrowserStep = { navigate: URL; arrived?: string };
export type BrowserJourney = {
	probeObservability?: boolean;
	name?: string;
	url: URL;
	ready?: string;
	steps: BrowserStep[];
};

export const browserPath = (origin: URL, path: string, previous?: URL) => {
	const url = URL.parse(path, origin);
	if (
		!path.startsWith('/') ||
		path.startsWith('//') ||
		path.includes('\\') ||
		!url ||
		url.origin !== origin.origin ||
		url.username ||
		url.password
	)
		throw new DoctorError(
			'Use same-origin browser paths starting with a single /.'
		);
	if (
		previous &&
		url.pathname + url.search === previous.pathname + previous.search
	)
		throw new DoctorError('Use a different route for each navigation.');

	return url;
};

const fields = (value: unknown, keys: string[], location: string) => {
	if (
		!isRecord(value) ||
		Object.keys(value).some((key) => !keys.includes(key))
	)
		throw new DoctorError(`${location} expects only ${keys.join(', ')}.`);

	return value;
};

const readText = (value: unknown, location: string) => {
	if (typeof value !== 'string' || !value.trim())
		throw new DoctorError(`${location} must be a nonempty string.`);

	return value;
};

const journey = (name: string, value: unknown, origin: URL) => {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(name) || name === 'all')
		throw new DoctorError(
			'Use a short alphanumeric scenario name with optional dots, hyphens or underscores. The name all is reserved.'
		);
	const location = `doctor.browser.${name}`;
	const input = fields(value, ['path', 'ready', 'steps'], location);
	const url = browserPath(origin, readText(input.path, `${location}.path`));
	const ready =
		input.ready === undefined
			? undefined
			: readText(input.ready, `${location}.ready`);
	const steps: BrowserStep[] = [];
	const entries: unknown = input.steps === undefined ? [] : input.steps;
	if (!Array.isArray(entries))
		throw new DoctorError(`${location}.steps must be an array.`);
	let previous = url;
	for (const entry of entries) {
		const key = `${location}.steps[${String(steps.length)}]`;
		const step = fields(entry, ['navigate', 'arrived'], key);
		const navigate = browserPath(
			origin,
			readText(step.navigate, `${key}.navigate`),
			previous
		);
		const arrived =
			step.arrived === undefined
				? undefined
				: readText(step.arrived, `${key}.arrived`);
		steps.push({ navigate, ...(arrived ? { arrived } : {}) });
		previous = navigate;
	}
	const result: BrowserJourney = {
		name,
		steps,
		url,
		...(ready ? { ready } : {})
	};

	return result;
};

// Resolve the entire selection before any browser is opened.
export const browserScenarios = (
	config: unknown,
	origin: URL,
	names: string[]
) => {
	const scenarios = getRecord(getRecord(config, 'doctor'), 'browser');
	if (!scenarios || !Object.keys(scenarios).length)
		throw new DoctorError(
			'Define named scenarios under doctor.browser in the app configuration.'
		);
	const plans = new Map(
		Object.entries(scenarios).map(([name, value]) => [
			name,
			journey(name, value, origin)
		])
	);
	if (names.length === 1 && names[0] === 'all') return [...plans.values()];
	if (
		!names.length ||
		new Set(names).size !== names.length ||
		names.includes('all')
	)
		throw new DoctorError(
			'Select distinct scenarios or use --scenario all on its own.'
		);

	return names.map((name) => {
		const plan = plans.get(name);
		if (!plan)
			throw new DoctorError(
				'Unknown browser scenario. Run absolute doctor --list-scenarios.'
			);

		return plan;
	});
};

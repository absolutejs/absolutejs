import { gunzipSync } from 'node:zlib';
import type { Page, Response as BrowserResponse } from 'playwright';
import type { Finding } from './frontendDoctor';
import { getRecord, getString, isRecord } from './config/guards';

const MAX_BODY = 5_000_000;
const MAX_ACK = 4096;
const DEADLINE = 12_000;
const POLL = 100;
const SETTLE = 250;
const MAX_EVENTS = 10000;
const MAX_REQUESTS = 32;
const errorsPath = '/api/observability/errors';
const replayPath = '/api/observability/replays';
type Replay = { nodes: Set<number>; masked: Set<number> };
type State = {
	event?: string;
	leak: boolean;
	replays: Map<string, Replay>;
	rejected: boolean;
};
const items = (value: unknown) =>
	Array.isArray(value) ? value.slice(0, MAX_EVENTS) : [];
const recordInput = (
	event: unknown,
	replay: Replay,
	id: string,
	mask: string
) => {
	const data = getRecord(event, 'data');
	if (!data) return;
	if (data.source === 5 && typeof data.id === 'number' && data.text === mask)
		replay.masked.add(data.id);
	for (const add of items(data.adds)) {
		const node = getRecord(add, 'node');
		if (
			node?.tagName === 'input' &&
			typeof node.id === 'number' &&
			getRecord(node, 'attributes')?.id === id
		)
			replay.nodes.add(node.id);
	}
};
const decode = (response: BrowserResponse) => {
	const request = response.request();
	const bytes = request.postDataBuffer();
	if (!bytes || bytes.length > MAX_BODY) return undefined;
	const raw =
		request.headers()['content-encoding'] === 'gzip'
			? gunzipSync(bytes, { maxOutputLength: MAX_BODY })
			: bytes;
	const data: unknown = JSON.parse(raw.toString('utf8'));

	return isRecord(data) ? data : undefined;
};

const accepted = async (response: BrowserResponse) => {
	if (
		!response.ok() ||
		Number(response.headers()['content-length']) > MAX_ACK
	)
		return undefined;
	const body = await response.body();
	if (body.length > MAX_ACK) return undefined;
	const data: unknown = JSON.parse(body.toString('utf8'));
	if (
		isRecord(data) &&
		typeof data.accepted === 'number' &&
		data.accepted > 0
	)
		return data;

	return undefined;
};

// Retain only per-run correlation keys and node ids. Never log bodies or identifiers.
const capture = async (
	response: BrowserResponse,
	state: State,
	id: string,
	secret: string
) => {
	const data = decode(response);
	if (!data) return;
	if (JSON.stringify(data).includes(secret)) state.leak = true;
	const ack = await accepted(response);
	if (!ack) {
		state.rejected = true;

		return;
	}
	if (new URL(response.url()).pathname === errorsPath) {
		const event = items(data.events).find(
			(value) => getString(value, 'message') === id
		);
		const replayId = getString(event, 'replayId');
		if (
			event &&
			typeof data.project === 'string' &&
			ack.project === data.project &&
			replayId
		)
			state.event = JSON.stringify([data.project, replayId]);

		return;
	}
	const manifest = getRecord(data, 'manifest');
	if (
		typeof manifest?.project !== 'string' ||
		!manifest.replayId ||
		ack.replayId !== manifest.replayId
	)
		return;
	const key = JSON.stringify([manifest.project, manifest.replayId]);
	const replay: Replay = state.replays.get(key) ?? {
		masked: new Set<number>(),
		nodes: new Set<number>()
	};
	const mask = '*'.repeat(secret.length);
	for (const chunk of items(data.chunks)) {
		if (isRecord(chunk))
			items(chunk.events).forEach((event) =>
				recordInput(event, replay, id, mask)
			);
	}
	state.replays.set(key, replay);
};

const matched = (state: State) => {
	const replay = state.event ? state.replays.get(state.event) : undefined;

	return (
		replay !== undefined &&
		[...replay.nodes].some((node) => replay.masked.has(node))
	);
};

const result = (detail: string, passed = false) => {
	const finding: Finding = {
		detail,
		label: 'Observability probe',
		status: passed ? 'ok' : 'fail'
	};

	return finding;
};
const waitForReceipt = async (state: State) => {
	const deadline = Date.now() + DEADLINE;
	while (Date.now() < deadline && !matched(state) && !state.leak) {
		// eslint-disable-next-line no-await-in-loop -- Await independently batched error and replay uploads.
		await Bun.sleep(POLL);
	}
};
export const probeObservability = async (page: Page, url: URL) => {
	const state: State = { leak: false, rejected: false, replays: new Map() };
	const id = `abs-probe-${crypto.randomUUID()}`;
	const secret = `test${crypto.randomUUID().replaceAll('-', '')}`;
	let count = 0;
	const observe = (response: BrowserResponse) => {
		const target = new URL(response.url());
		if (
			target.origin !== url.origin ||
			![errorsPath, replayPath].includes(target.pathname) ||
			response.request().method() !== 'POST' ||
			count >= MAX_REQUESTS
		)
			return;
		count++;
		void capture(response, state, id, secret).catch(() => {
			state.rejected = true;
		});
	};
	page.on('response', observe);
	try {
		await page.evaluate(
			({ origin, marker }) => {
				if (location.origin !== origin) throw Error();
				const input = document.createElement('input');
				input.id = marker;
				input.autocomplete = 'off';
				document.body.append(input);
			},
			{ marker: id, origin: url.origin }
		);
		await page.locator(`#${id}`).fill(secret);
		await Bun.sleep(SETTLE);
		await page.evaluate(
			({ origin, marker }) => {
				if (location.origin !== origin) throw Error();
				window.dispatchEvent(
					new ErrorEvent('error', {
						error: new Error(marker),
						message: marker
					})
				);
			},
			{ marker: id, origin: url.origin }
		);
		await waitForReceipt(state);
		if (state.leak)
			return result(
				'The synthetic input appeared unmasked. Enable input masking before recording sessions.'
			);
		if (matched(state))
			return result(
				'The relay acknowledged the synthetic error and matching replay with a masked test input.',
				true
			);
		if (state.rejected)
			return result(
				'A relay upload failed or returned an invalid acknowledgment. Check the relay version, credentials and project settings.'
			);
		if (!state.event)
			return result(
				'No acknowledged test error with a replay ID. Check initialization, consent, sampling and error delivery.'
			);

		return result(
			'No matching acknowledged replay with the masked input. Check recording, masking, sampling and upload settings.'
		);
	} finally {
		page.off('response', observe);
	}
};

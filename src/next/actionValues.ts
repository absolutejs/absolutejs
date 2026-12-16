/* The values a converted Next.js app's server actions send and return
 * (docs/NEXTJS_MIGRATION_PLAN.md, "Server actions"), on the wire.
 *
 * Next's actions take and return more than JSON: dates, maps, sets,
 * `undefined`, big integers, typed arrays, files. Here the same values go
 * as JSON with a tag for each that JSON cannot hold (`{ "$t": "Date", … }`),
 * so arguments, results, bound arguments and an inline action's captured
 * values arrive as they were sent. Binary values (a Blob, a File, a
 * FormData) are not inlined: `toWire` hands each to `collect` and writes
 * its index, and the request carries it as a multipart part.
 *
 * A plain object that happens to have a `$t` key is written as its
 * entries, so no sent value is mistaken for a tag. No imports: both the
 * browser stand-in and the server routes use this. */

export type WireValue =
	| boolean
	| null
	| number
	| string
	| WireValue[]
	| { [key: string]: WireValue };

const TAG = '$t';
type TypedArrayName =
	| 'BigInt64Array'
	| 'BigUint64Array'
	| 'Float32Array'
	| 'Float64Array'
	| 'Int8Array'
	| 'Int16Array'
	| 'Int32Array'
	| 'Uint8Array'
	| 'Uint8ClampedArray'
	| 'Uint16Array'
	| 'Uint32Array';
const TYPED_ARRAYS: { [Name in TypedArrayName]: (typeof globalThis)[Name] } = {
	BigInt64Array,
	BigUint64Array,
	Float32Array,
	Float64Array,
	Int8Array,
	Int16Array,
	Int32Array,
	Uint8Array,
	Uint8ClampedArray,
	Uint16Array,
	Uint32Array
};
type Collect = (value: Blob | FormData) => number;

const isTypedArrayName = (name: string): name is TypedArrayName =>
	Object.hasOwn(TYPED_ARRAYS, name);

const bytesToBase64 = (bytes: Uint8Array) => {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);

	return btoa(binary);
};

const base64ToBytes = (text: string) =>
	Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

const tagged = (tag: string, value?: WireValue) => {
	const wire: WireValue =
		value === undefined ? { [TAG]: tag } : { [TAG]: tag, v: value };

	return wire;
};

const numberToWire = (value: number) => {
	if (Number.isNaN(value)) return tagged('NaN');
	if (value === Infinity) return tagged('Infinity');
	if (value === -Infinity) return tagged('-Infinity');
	if (Object.is(value, -0)) return tagged('-0');

	return value;
};

const isBinary = (value: object): value is Blob | FormData =>
	(typeof Blob !== 'undefined' && value instanceof Blob) ||
	(typeof FormData !== 'undefined' && value instanceof FormData);

const isPlainObject = (value: object): value is Record<string, unknown> => {
	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
};

const objectToWire: (
	value: object,
	collect: Collect | undefined
) => WireValue = (value, collect) => {
	const wire = (inner: unknown) => toWire(inner, collect);
	if (Array.isArray(value)) return value.map(wire);
	if (value instanceof Date) return tagged('Date', value.toISOString());
	if (value instanceof Map)
		return tagged(
			'Map',
			[...value].map(([key, inner]) => [wire(key), wire(inner)])
		);
	if (value instanceof Set) return tagged('Set', [...value].map(wire));
	if (value instanceof URL) return tagged('URL', value.href);
	if (value instanceof RegExp)
		return tagged('RegExp', [value.source, value.flags]);
	if (ArrayBuffer.isView(value) && !(value instanceof DataView))
		return tagged(value.constructor.name, [
			bytesToBase64(
				new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
			)
		]);
	if (value instanceof ArrayBuffer)
		return tagged('ArrayBuffer', bytesToBase64(new Uint8Array(value)));
	if (isBinary(value)) {
		if (!collect)
			throw new TypeError(
				'A Blob, File or FormData can only be sent to a server action as an argument.'
			);

		return tagged(
			value instanceof FormData ? 'FormData' : 'Blob',
			collect(value)
		);
	}
	if (!isPlainObject(value))
		throw new TypeError(
			`A ${value.constructor.name} cannot be sent to or from a server action: send its data as plain values.`
		);
	const entries = Object.entries(value);
	if (Object.hasOwn(value, TAG))
		return tagged(
			'Object',
			entries.map(([key, inner]) => [key, wire(inner)])
		);
	const record: Record<string, WireValue> = {};
	for (const [key, inner] of entries) record[key] = wire(inner);

	return record;
};

/** `value` as JSON a server action's request or answer can carry. */
export const toWire: (value: unknown, collect?: Collect) => WireValue = (
	value,
	collect
) => {
	if (value === undefined) return tagged('undefined');
	if (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string'
	)
		return value;
	if (typeof value === 'number') return numberToWire(value);
	if (typeof value === 'bigint') return tagged('BigInt', value.toString());
	if (typeof value === 'object') return objectToWire(value, collect);
	throw new TypeError(
		`A ${typeof value} cannot be sent to or from a server action.`
	);
};

/** A binary value back from the request, by its index and kind. */
export type Resolve = (index: number, kind: 'Blob' | 'FormData') => unknown;

const isWireRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const typedArrayFrom = (name: TypedArrayName, text: string) => {
	const bytes = base64ToBytes(text);
	const Constructor = TYPED_ARRAYS[name];

	return new Constructor(
		bytes.buffer,
		bytes.byteOffset,
		bytes.byteLength / Constructor.BYTES_PER_ELEMENT
	);
};

const listOf = (value: unknown) => (Array.isArray(value) ? value : []);

const SIMPLE_TAGS: Record<string, unknown> = {
	'-0': -0,
	'-Infinity': -Infinity,
	Infinity,
	NaN,
	undefined
};

const fromTag: (
	tag: string,
	value: unknown,
	resolve: Resolve | undefined
) => unknown = (tag, value, resolve) => {
	const back = (inner: unknown) => fromWire(inner, resolve);
	if (Object.hasOwn(SIMPLE_TAGS, tag)) return SIMPLE_TAGS[tag];
	if (tag === 'Date') return new Date(String(value));
	if (tag === 'BigInt') return BigInt(String(value));
	if (tag === 'URL') return new URL(String(value));
	if (tag === 'Map')
		return new Map(
			listOf(value).map((entry) => {
				const [key, inner] = listOf(entry);

				return [back(key), back(inner)];
			})
		);
	if (tag === 'Set') return new Set(listOf(value).map(back));
	if (tag === 'RegExp') {
		const [source, flags] = listOf(value);

		return new RegExp(String(source), String(flags));
	}
	if (tag === 'ArrayBuffer') return base64ToBytes(String(value)).buffer;
	if (isTypedArrayName(tag))
		return typedArrayFrom(tag, String(listOf(value)[0]));
	if (tag === 'Blob' || tag === 'FormData')
		return resolve?.(Number(value), tag);
	if (tag === 'Object')
		return Object.fromEntries(
			listOf(value).map((entry) => {
				const [key, inner] = listOf(entry);

				return [String(key), back(inner)];
			})
		);

	return undefined;
};

/** What `toWire` wrote, as it was. `resolve` gives back a binary value
 *  by the index `toWire` handed out. */
export const fromWire: (value: unknown, resolve?: Resolve) => unknown = (
	value,
	resolve
) => {
	if (Array.isArray(value))
		return value.map((inner) => fromWire(inner, resolve));
	if (!isWireRecord(value)) return value;
	const tag = value[TAG];
	if (typeof tag === 'string') return fromTag(tag, value.v, resolve);
	const record: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(value))
		record[key] = fromWire(inner, resolve);

	return record;
};

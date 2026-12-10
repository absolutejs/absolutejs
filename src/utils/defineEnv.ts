import { env as bunEnv } from 'bun';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Type, type TProperties } from 'typebox';
import type { TLocalizedValidationError } from 'typebox/error';
import { Value } from 'typebox/value';
import { registerEnvFormats } from './envFormats';
import {
	envPlaceholders,
	isInspectingEnv,
	recordEnvSchema
} from './envInspect';

const SENSITIVE_PATTERN = /SECRET|KEY|TOKEN|PASSWORD/i;

const isSensitive = (key: string) => SENSITIVE_PATTERN.test(key);

const formatEnvErrors = (
	properties: TProperties,
	converted: Record<string, unknown>,
	errors: TLocalizedValidationError[]
) => {
	const errorsByKey = new Map<string, TLocalizedValidationError>();
	/* A missing property is reported on the object, not under its own
	 * path: the names are in the error's `requiredProperties`. */
	const keysOf = (error: TLocalizedValidationError) =>
		error.keyword === 'required'
			? error.params.requiredProperties
			: [error.instancePath.replace(/^\//, '')];
	const keyed = errors.flatMap((error) =>
		keysOf(error).map((key) => ({ error, key }))
	);
	for (const { error, key } of keyed) {
		if (!key || errorsByKey.has(key)) continue;
		errorsByKey.set(key, error);
	}

	const lines = Object.keys(properties).map((key) => {
		const error = errorsByKey.get(key);
		if (error) {
			const value = converted[key];
			const detail =
				value === undefined
					? 'required but not set'
					: `${error.message}, got ${JSON.stringify(value)}`;

			return `  \u2717 ${key} \u2014 ${detail}`;
		}
		const value = converted[key];
		const display = isSensitive(key) ? 'set' : JSON.stringify(value);

		return `  \u2713 ${key} \u2014 ${display}`;
	});

	return `Environment validation failed:\n${lines.join('\n')}`;
};

const checkEnvFileSecurity = (properties: TProperties) => {
	const cwd = process.cwd();
	const envPath = resolve(cwd, '.env');

	if (!existsSync(envPath)) return;

	const sensitiveKeys = Object.keys(properties).filter(isSensitive);
	if (sensitiveKeys.length === 0) return;

	const envContent = readFileSync(envPath, 'utf-8');
	const presentKeys = sensitiveKeys.filter((key) =>
		envContent.includes(`${key}=`)
	);
	if (presentKeys.length === 0) return;

	const gitignorePath = resolve(cwd, '.gitignore');
	if (existsSync(gitignorePath)) {
		const gitignore = readFileSync(gitignorePath, 'utf-8');
		if (gitignore.split('\n').some((line) => line.trim() === '.env'))
			return;
	}

	console.warn(
		`[absolutejs] Warning: .env contains sensitive variables (${presentKeys.join(', ')}) but is not listed in .gitignore`
	);
};

export const defineEnv = <T extends TProperties>(properties: T) => {
	/* Before the schema is used for anything: TypeBox holds no format
	 * validators of its own and a schema naming a format it does not hold
	 * fails closed, so `format: 'uri'` rejected every value until now. */
	registerEnvFormats();
	const schema = Type.Object(properties);

	/* A tool asking what this project declares, rather than an app
	 * starting up: a module that reads a variable while it is being
	 * imported still evaluates, instead of throwing on the first missing
	 * one — which is the thing the tool is trying to report.
	 *
	 * The placeholders are built here rather than with `Value.Create`,
	 * which refuses a formatted string that has no default ("String types
	 * with formats must specify a default value") — so inspection would
	 * have failed on `format: 'uri'`, the exact case the format registry
	 * exists for. */
	if (isInspectingEnv()) {
		recordEnvSchema(properties);

		return Object.freeze(
			Value.Decode(
				schema,
				Value.Convert(schema, envPlaceholders(properties))
			)
		);
	}

	/* Only the variables that are set. `Value.Convert` turns an
	 * `undefined` into `""` or `0`, so a key carried as `undefined` would
	 * reach validation as a value and a required variable that is not set
	 * would pass. */
	const raw: Record<string, unknown> = {};
	for (const key of Object.keys(properties)) {
		const value = bunEnv[key];
		if (value !== undefined) raw[key] = value;
	}

	Value.Default(schema, raw);
	const converted = Value.Convert(schema, raw);

	const errors = Value.Errors(schema, converted);
	if (errors.length > 0) {
		throw new Error(formatEnvErrors(properties, raw, errors));
	}

	checkEnvFileSecurity(properties);

	return Object.freeze(Value.Decode(schema, converted));
};

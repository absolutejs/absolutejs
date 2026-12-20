import { describe, expect, test } from 'bun:test';
import {
	islandNoscriptHtml,
	islandNoscriptPieces,
	islandNoscriptStyle
} from '../../../src/core/islandNoscript';
import { splitIslandAtSlots } from '../../../src/core/islandSlots';
import { stripIslandNoscriptCopies } from '../../../src/core/islandSlotSources';

/* The opt-in `noscriptSlots` copy of an island with slots: the island's
 * markup with each slot's content in place, for a browser without
 * JavaScript. */

const ISLAND =
	'<div data-island="true"><absolute-slot name="second"></absolute-slot>' +
	'<absolute-slot hidden="" name="first"></absolute-slot></div>';

describe('cutting an island at its slots', () => {
	test('in document order, whatever order the names come in', () => {
		expect(
			splitIslandAtSlots(ISLAND, ['first', 'second', 'later'])
		).toEqual({
			parts: [
				'<div data-island="true"><absolute-slot name="second">',
				'</absolute-slot><absolute-slot hidden="" name="first">',
				'</absolute-slot></div>'
			],
			placed: ['second', 'first'],
			unplaced: ['later']
		});
	});

	test('an island with none of the slots is one part', () => {
		expect(splitIslandAtSlots('<div></div>', ['a'])).toEqual({
			parts: ['<div></div>'],
			placed: [],
			unplaced: ['a']
		});
	});
});

describe('the noscript copy', () => {
	test('puts each slot’s content in place, and an unplaced one after, named', () => {
		expect(
			islandNoscriptHtml(ISLAND, {
				first: '<p>A</p>',
				later: '<p>C</p>',
				second: '<p>B</p>'
			})
		).toBe(
			'<div data-island="true"><absolute-slot name="second"><p>B</p>' +
				'</absolute-slot><absolute-slot hidden="" name="first"><p>A</p>' +
				'</absolute-slot></div><div data-absolute-slot-name="later"><p>C</p></div>'
		);
	});

	test('as pieces, for a page that renders the content itself', () => {
		expect(islandNoscriptPieces(ISLAND, ['first', 'later'])).toEqual([
			{
				html: '<div data-island="true"><absolute-slot name="second"></absolute-slot><absolute-slot hidden="" name="first">',
				slot: 'first'
			},
			{ html: '</absolute-slot></div>', slot: null },
			{ html: '<div data-absolute-slot-name="later">', slot: 'later' },
			{ html: '</div>', slot: null }
		]);
	});

	test('its style hides the island and its content where they were rendered', () => {
		expect(islandNoscriptStyle('s1', 'n"1')).toBe(
			'<style nonce="n&quot;1">[data-absolute-slot-owner="s1"],[data-absolute-slot-source="s1"]{display:none!important}</style>'
		);
		expect(islandNoscriptStyle('s1')).toStartWith('<style>');
	});

	test('a page fetched to be parsed drops its copies, as a browser running scripts reads them', () => {
		expect(
			stripIslandNoscriptCopies(
				'<p>a</p><noscript data-absolute-slot-noscript="s1"><style nonce="x">s</style><div>copy</div></noscript>' +
					'<noscript>kept</noscript><NOSCRIPT data-absolute-slot-noscript="s2">two</NOSCRIPT ><p>b</p>'
			)
		).toBe('<p>a</p><noscript>kept</noscript><p>b</p>');
	});
});

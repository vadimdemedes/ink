import test, {before, after, type TestContext} from 'node:test';
import colorize from '../src/colorize.js';
import {enableTestColors, disableTestColors} from './helpers/force-colors.js';

before(enableTestColors);
after(disableTestColors);

for (const type of ['foreground', 'background'] as const) {
	test(`RGB ${type} colors allow whitespace around components`, (t: TestContext) => {
		const prefix = type === 'foreground' ? 38 : 48;
		const reset = type === 'foreground' ? 39 : 49;
		const expected = `\u{1B}[${prefix};2;232;131;136mTest\u{1B}[${reset}m`;

		for (const color of [
			'rgb(232 , 131 , 136)',
			'rgb(  232,  131,  136  )',
			'rgb(\t232\t,\n131\n,\t136\t)',
		]) {
			t.assert.strictEqual(colorize('Test', color, type), expected);
		}
	});
}

for (const type of ['foreground', 'background'] as const) {
	test(`ANSI 256 ${type} colors allow whitespace around the value`, (t: TestContext) => {
		const prefix = type === 'foreground' ? 38 : 48;
		const reset = type === 'foreground' ? 39 : 49;
		const expected = `\u{1B}[${prefix};5;194mTest\u{1B}[${reset}m`;

		t.assert.strictEqual(colorize('Test', 'ansi256(  194  )', type), expected);
	});
}

for (const [color, parameters] of [
	['#f00', '2;255;0;0'],
	['#F00', '2;255;0;0'],
	['#f008', '2;255;0;0'],
	['#12aBeF', '2;18;171;239'],
	['#12aBeF80', '2;18;171;239'],
	['rgb(0, 0, 0)', '2;0;0;0'],
	['rgb(255, 255, 255)', '2;255;255;255'],
	['ansi256(0)', '5;0'],
	['ansi256(255)', '5;255'],
] as const) {
	for (const type of ['foreground', 'background'] as const) {
		test(`applies ${type} color ${color}`, (t: TestContext) => {
			const prefix = type === 'foreground' ? 38 : 48;
			const reset = type === 'foreground' ? 39 : 49;

			t.assert.strictEqual(
				colorize('Test', color, type),
				`\u{1B}[${prefix};${parameters}mTest\u{1B}[${reset}m`,
			);
		});
	}
}

for (const color of [
	'level',
	'constructor',
	'bold',
	'bgRed',
	'unknown',
	'rgb(23 2, 131, 136)',
	'rgb(232, , 136)',
	'rgb(256, 131, 136)',
	'rgb(232, 256, 136)',
	'rgb(232, 131, 256)',
	'ansi256(256)',
	'#gggggg',
	'#ff00000g',
	'#12',
	'#12345',
	'#1234567',
	'#123456789',
]) {
	for (const type of ['foreground', 'background'] as const) {
		test(`ignores invalid ${type} color ${color}`, (t: TestContext) => {
			t.assert.strictEqual(colorize('Test', color, type), 'Test');
		});
	}
}

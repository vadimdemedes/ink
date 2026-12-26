import test, {type TestContext} from 'node:test';
import React from 'react';
import {Box, Text} from '../src/index.js';
import {renderToString} from './helpers/render-to-string.js';

const red = '\u{1B}[31m';
const green = '\u{1B}[32m';
const foregroundEnd = '\u{1B}[39m';

// `git` ends a color with `ESC[m`.
for (const [name, reset] of [
	['ESC[m', '\u{1B}[m'],
	['ESC[00m', '\u{1B}[00m'],
	['C1 CSI m', '\u{9B}m'],
	['ESC[0m', '\u{1B}[0m'],
]) {
	test(`${name} ends every color before it`, (t: TestContext) => {
		// A line of `git diff --word-diff=color`.
		const output = renderToString(
			<Text>{`one ${red}two${reset}${green}2${reset} three ${green}x${reset}`}</Text>,
		);

		t.assert.strictEqual(
			output,
			`one ${red}two${green}2${foregroundEnd} three ${green}x${foregroundEnd}`,
		);
	});

	test(`${name} does not carry a color to the next line or a sibling`, (t: TestContext) => {
		const output = renderToString(
			<Box>
				<Text>{`${red}a${reset}\n${red}b${reset}c`}</Text>
				<Text>|</Text>
			</Box>,
		);

		t.assert.strictEqual(
			output,
			`${red}a${foregroundEnd} |\n${red}b${foregroundEnd}c`,
		);
	});
}

test('grep output keeps the color of every match', (t: TestContext) => {
	const match = '\u{1B}[01;31m\u{1B}[Kfoo\u{1B}[m\u{1B}[K';
	const output = renderToString(<Text>{`${match} bar ${match} baz`}</Text>);
	const styledMatch = `\u{1B}[1m${red}foo${foregroundEnd}\u{1B}[22m`;

	t.assert.strictEqual(output, `${styledMatch} bar ${styledMatch} baz`);
});

test('a bold parameter with a leading zero combines with dim', (t: TestContext) => {
	const output = renderToString(
		<Text>{'\u{1B}[2mdim\u{1B}[01mboth\u{1B}[m'}</Text>,
	);

	t.assert.strictEqual(output, '\u{1B}[2mdim\u{1B}[1mboth\u{1B}[22m');
});

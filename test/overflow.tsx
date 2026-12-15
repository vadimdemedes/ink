import test, {type TestContext} from 'node:test';
import React from 'react';
import boxen, {type Options} from 'boxen';
import sliceAnsi from 'slice-ansi';
import {Box, Static, Text, Transform, render} from '../src/index.js';
import {
	renderToString,
	renderToStringAsync,
} from './helpers/render-to-string.js';
import createStdout from './helpers/create-stdout.js';
import {reconstructTerminalLines} from './helpers/reconstruct-terminal.js';

const box = (text: string, options?: Options): string =>
	boxen(text, {
		...options,
		borderStyle: 'round',
	});

const clipX = (text: string, columns: number): string =>
	text
		.split('\n')
		.map(line => sliceAnsi(line, 0, columns).trim())
		.join('\n');

test('vertical clipping preserves Transform line indices', (t: TestContext) => {
	const output = renderToString(
		<Box height={2} overflow="hidden" contentOffsetY={1}>
			<Box flexDirection="column" flexShrink={0}>
				<Transform
					transform={(line, index) => line.replaceAll('x', () => String(index))}
				>
					<Text>{'xx\nxx\nxx'}</Text>
				</Transform>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '11\n22');
});

test('overflowX - single text node in a box inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello');
});

test('overflowX - single text node in a zero-width overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box>
			<Box width={0} overflowX="hidden">
				<Text>hello</Text>
			</Box>
			<Text>|</Text>
		</Box>,
	);

	t.assert.strictEqual(output, '|');
});

test('overflowX - single text node inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden" borderStyle="round">
			<Box width={16} flexShrink={0}>
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('Hell'));
});

test('overflowX - single text node in a box with border inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box width={16} flexShrink={0} borderStyle="round">
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, clipX(box('Hello'), 6));
});

test('overflowX - multiple text nodes in a box inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box width={12} flexShrink={0}>
				<Text>Hello </Text>
				<Text>World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello');
});

test('overflowX - multiple text nodes in a box inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={8} overflowX="hidden" borderStyle="round">
			<Box width={12} flexShrink={0}>
				<Text>Hello </Text>
				<Text>World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('Hello '));
});

test('overflowX - multiple text nodes in a box with border inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={8} overflowX="hidden">
			<Box width={12} flexShrink={0} borderStyle="round">
				<Text>Hello </Text>
				<Text>World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, clipX(box('HelloWo\n'), 8));
});

test('overflowX - multiple boxes inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box width={6} flexShrink={0}>
				<Text>Hello </Text>
			</Box>
			<Box width={6} flexShrink={0}>
				<Text>World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello');
});

test('overflowX - multiple boxes inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={8} overflowX="hidden" borderStyle="round">
			<Box width={6} flexShrink={0}>
				<Text>Hello </Text>
			</Box>
			<Box width={6} flexShrink={0}>
				<Text>World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('Hello '));
});

test('overflowX - box before left edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box marginLeft={-12} width={6} flexShrink={0}>
				<Text>Hello</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '');
});

test('overflowX - box before left edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden" borderStyle="round">
			<Box marginLeft={-12} width={6} flexShrink={0}>
				<Text>Hello</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box(' '.repeat(4)));
});

test('overflowX - box intersecting with left edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box marginLeft={-3} width={12} flexShrink={0}>
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'lo Wor');
});

test('overflowX - box intersecting with left edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={8} overflowX="hidden" borderStyle="round">
			<Box marginLeft={-3} width={12} flexShrink={0}>
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('lo Wor'));
});

test('overflowX - box after right edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box marginLeft={6} width={6} flexShrink={0}>
				<Text>Hello</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '');
});

test('overflowX - box intersecting with right edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} overflowX="hidden">
			<Box marginLeft={3} width={6} flexShrink={0}>
				<Text>Hello</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '   Hel');
});

test('overflowY - single text node inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={1} overflowY="hidden">
			<Text>Hello{'\n'}World</Text>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello');
});

test('overflowY - single text node inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={20} height={3} overflowY="hidden" borderStyle="round">
			<Text>Hello{'\n'}World</Text>
		</Box>,
	);

	t.assert.strictEqual(output, box('Hello'.padEnd(18, ' ')));
});

test('overflowY - multiple boxes inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={2} overflowY="hidden" flexDirection="column">
			<Box flexShrink={0}>
				<Text>Line #1</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #2</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #3</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #4</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Line #1\nLine #2');
});

test('overflowY - multiple boxes inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box
			width={9}
			height={4}
			overflowY="hidden"
			flexDirection="column"
			borderStyle="round"
		>
			<Box flexShrink={0}>
				<Text>Line #1</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #2</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #3</Text>
			</Box>
			<Box flexShrink={0}>
				<Text>Line #4</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('Line #1\nLine #2'));
});

test('overflowY - box above top edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={1} overflowY="hidden">
			<Box marginTop={-2} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '');
});

test('overflowY - box above top edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={7} height={3} overflowY="hidden" borderStyle="round">
			<Box marginTop={-3} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box(' '.repeat(5)));
});

test('overflowY - box intersecting with top edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={1} overflowY="hidden">
			<Box marginTop={-1} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'World');
});

test('overflowY - box intersecting with top edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={7} height={3} overflowY="hidden" borderStyle="round">
			<Box marginTop={-1} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('World'));
});

test('overflowY - box below bottom edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={1} overflowY="hidden">
			<Box marginTop={1} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '');
});

test('overflowY - box below bottom edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={7} height={3} overflowY="hidden" borderStyle="round">
			<Box marginTop={2} height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box(' '.repeat(5)));
});

test('overflowY - box intersecting with bottom edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box height={1} overflowY="hidden">
			<Box height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello');
});

test('overflowY - box intersecting with bottom edge of overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box width={7} height={3} overflowY="hidden" borderStyle="round">
			<Box height={2} flexShrink={0}>
				<Text>Hello{'\n'}World</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, box('Hello'));
});

test('overflowX visible overrides overflow hidden while preserving vertical clipping', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} height={2}>
			<Box width={3} height={1} overflow="hidden" overflowX="visible">
				<Box width={6} height={2} flexShrink={0}>
					<Text>{'ABCDEF\nGHIJKL'}</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'ABCDEF\n');
});

test('overflowY visible overrides overflow hidden while preserving horizontal clipping', (t: TestContext) => {
	const output = renderToString(
		<Box width={6} height={2}>
			<Box width={3} height={1} overflow="hidden" overflowY="visible">
				<Box width={6} height={2} flexShrink={0}>
					<Text>{'ABCDEF\nGHIJKL'}</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'ABC\nGHI');
});

test('overflow - single text node inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box paddingBottom={1}>
			<Box width={6} height={1} overflow="hidden">
				<Box width={12} height={2} flexShrink={0}>
					<Text>Hello{'\n'}World</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'Hello\n');
});

test('overflow - single text node inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box paddingBottom={1}>
			<Box width={8} height={3} overflow="hidden" borderStyle="round">
				<Box width={12} height={2} flexShrink={0}>
					<Text>Hello{'\n'}World</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, `${box('Hello ')}\n`);
});

test('overflow - multiple boxes inside overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box paddingBottom={1}>
			<Box width={4} height={1} overflow="hidden">
				<Box width={2} height={2} flexShrink={0}>
					<Text>TL{'\n'}BL</Text>
				</Box>
				<Box width={2} height={2} flexShrink={0}>
					<Text>TR{'\n'}BR</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'TLTR\n');
});

test('overflow - multiple boxes inside overflow container with border', (t: TestContext) => {
	const output = renderToString(
		<Box paddingBottom={1}>
			<Box width={6} height={3} overflow="hidden" borderStyle="round">
				<Box width={2} height={2} flexShrink={0}>
					<Text>TL{'\n'}BL</Text>
				</Box>
				<Box width={2} height={2} flexShrink={0}>
					<Text>TR{'\n'}BR</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, `${box('TLTR')}\n`);
});

test('overflow - box intersecting with top left edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={4} height={4} overflow="hidden">
			<Box marginTop={-2} marginLeft={-2} width={4} height={4} flexShrink={0}>
				<Text>
					AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
				</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'CC\nDD\n\n');
});

test('overflow - box intersecting with top right edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={4} height={4} overflow="hidden">
			<Box marginTop={-2} marginLeft={2} width={4} height={4} flexShrink={0}>
				<Text>
					AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
				</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '  CC\n  DD\n\n');
});

test('overflow - box intersecting with bottom left edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={4} height={4} overflow="hidden">
			<Box marginTop={2} marginLeft={-2} width={4} height={4} flexShrink={0}>
				<Text>
					AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
				</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '\n\nAA\nBB');
});

test('overflow - box intersecting with bottom right edge of overflow container', (t: TestContext) => {
	const output = renderToString(
		<Box width={4} height={4} overflow="hidden">
			<Box marginTop={2} marginLeft={2} width={4} height={4} flexShrink={0}>
				<Text>
					AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
				</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, '\n\n  AA\n  BB');
});

test('nested overflow', (t: TestContext) => {
	const output = renderToString(
		<Box paddingBottom={1}>
			<Box width={4} height={4} overflow="hidden" flexDirection="column">
				<Box width={2} height={2} overflow="hidden">
					<Box width={4} height={4} flexShrink={0}>
						<Text>
							AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
						</Text>
					</Box>
				</Box>

				<Box width={4} height={3}>
					<Text>
						XXXX{'\n'}YYYY{'\n'}ZZZZ
					</Text>
				</Box>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(output, 'AA\nBB\nXXXX\nYYYY\n');
});

// See https://github.com/vadimdemedes/ink/pull/564#issuecomment-1637022742
test('out of bounds writes do not crash', (t: TestContext) => {
	const output = renderToString(
		<Box width={12} height={10} borderStyle="round" />,
		{columns: 10},
	);

	const expected = boxen('', {
		width: 12,
		height: 10,
		borderStyle: 'round',
	})
		.split('\n')
		.map(line => line.slice(0, 10).trimEnd())
		.join('\n');

	t.assert.strictEqual(output, expected);
});

test('output wider than the terminal is clipped', (t: TestContext) => {
	const output = renderToString(
		<Box width={30} flexShrink={0}>
			<Text>{'A'.repeat(30)}</Text>
		</Box>,
		{columns: 20},
	);

	t.assert.strictEqual(output, 'A'.repeat(20));
});

test('wide character crossing the terminal edge is blanked', (t: TestContext) => {
	const output = renderToString(
		<Box width={11} flexShrink={0}>
			<Text>{'A'.repeat(9)}你</Text>
		</Box>,
		{columns: 10},
	);

	t.assert.strictEqual(output, 'A'.repeat(9));
});

test('static output wider than the terminal is clipped', async (t: TestContext) => {
	const stdout = createStdout(20);
	const instance = render(
		<Static items={['item']}>
			{item => (
				<Box key={item} width={30} flexShrink={0}>
					<Text>{'A'.repeat(30)}</Text>
				</Box>
			)}
		</Static>,
		{stdout, interactive: true, patchConsole: false},
	);

	t.after(() => {
		instance.unmount();
	});

	await instance.waitUntilRenderFlush?.();

	const lines = reconstructTerminalLines(
		stdout.getWrites().join('').replaceAll('\n', '\r\n'),
		10,
	).filter(Boolean);

	t.assert.deepStrictEqual(lines, ['A'.repeat(20)]);
});

test('leading zero-width character fits when the line overflows by its mark', (t: TestContext) => {
	const output = renderToString(<Text>{'\u{301}XY'}</Text>, {columns: 2});

	t.assert.strictEqual(output, '\u{301}XY');
});

test('static output is not clipped to the width of the Static element', (t: TestContext) => {
	const output = renderToString(
		<Static items={['ABCDEF']} style={{width: 3}}>
			{item => (
				<Box key={item} width={6} flexShrink={0}>
					<Text>{item}</Text>
				</Box>
			)}
		</Static>,
		{columns: 10},
	);

	t.assert.strictEqual(output, 'ABCDEF\n');
});

test('static output is not clipped to the width of the Static element with render()', (t: TestContext) => {
	const stdout = createStdout(10);
	const instance = render(
		<Static items={['ABCDEF']} style={{width: 3}}>
			{item => (
				<Box key={item} width={6} flexShrink={0}>
					<Text>{item}</Text>
				</Box>
			)}
		</Static>,
		{stdout, debug: true},
	);

	t.after(() => {
		instance.unmount();
	});

	t.assert.strictEqual(stdout.get(), 'ABCDEF\n');
});

test('static output wider than the Static element is clipped when overflow is hidden', (t: TestContext) => {
	const output = renderToString(
		<Static items={['ABCDEF']} style={{width: 3, overflowX: 'hidden'}}>
			{item => (
				<Box key={item} width={6} flexShrink={0}>
					<Text>{item}</Text>
				</Box>
			)}
		</Static>,
		{columns: 10},
	);

	t.assert.strictEqual(output, 'ABC\n');
});

// Concurrent mode tests
test('overflowX - single text node in a box inside overflow container - concurrent', async (t: TestContext) => {
	const output = await renderToStringAsync(
		<Box width={6} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>Hello World</Text>
			</Box>
		</Box>,
	);
	t.assert.strictEqual(output, 'Hello');
});

test('overflowY - single text node inside overflow container - concurrent', async (t: TestContext) => {
	const output = await renderToStringAsync(
		<Box height={1} overflowY="hidden">
			<Text>Hello{'\n'}World</Text>
		</Box>,
	);
	t.assert.strictEqual(output, 'Hello');
});

test('overflow - single text node inside overflow container - concurrent', async (t: TestContext) => {
	const output = await renderToStringAsync(
		<Box paddingBottom={1}>
			<Box width={6} height={1} overflow="hidden">
				<Box width={12} height={2} flexShrink={0}>
					<Text>Hello{'\n'}World</Text>
				</Box>
			</Box>
		</Box>,
	);
	t.assert.strictEqual(output, 'Hello\n');
});

test('nested overflow - concurrent', async (t: TestContext) => {
	const output = await renderToStringAsync(
		<Box paddingBottom={1}>
			<Box width={4} height={4} overflow="hidden" flexDirection="column">
				<Box width={2} height={2} overflow="hidden">
					<Box width={4} height={4} flexShrink={0}>
						<Text>
							AAAA{'\n'}BBBB{'\n'}CCCC{'\n'}DDDD
						</Text>
					</Box>
				</Box>

				<Box width={4} height={3}>
					<Text>
						XXXX{'\n'}YYYY{'\n'}ZZZZ
					</Text>
				</Box>
			</Box>
		</Box>,
	);
	t.assert.strictEqual(output, 'AA\nBB\nXXXX\nYYYY\n');
});

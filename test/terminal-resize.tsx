import process from 'node:process';
import test, {type TestContext} from 'node:test';
import ansiEscapes from 'ansi-escapes';
import delay from 'delay';
import stripAnsi from 'strip-ansi';
import React, {Suspense, use, useEffect, useLayoutEffect} from 'react';
import {
	render,
	Box,
	Static,
	Text,
	useWindowSize,
	useCursor,
} from '../src/index.js';
import {homeAndEraseDown} from '../src/ink.js';
import {bsu} from '../src/write-synchronized.js';
import {reconstructTerminalLines} from './helpers/reconstruct-terminal.js';
import createStdout, {type FakeStdout} from './helpers/create-stdout.js';

const getWriteContents = (stdout: FakeStdout): string[] =>
	stdout
		.getWrites()
		.filter(
			w =>
				w.length > 0 &&
				!w.startsWith('\u{1B}[?25') &&
				!w.startsWith('\u{1B}[?2026'),
		);

// A width decrease clears the frame with a standalone `eraseLines` write before the synchronized frame write; a regular rerender folds the erase into the frame write itself.
const writesAfter = (stdout: FakeStdout, count: number): string[] =>
	stdout.getWrites().slice(count);

test('useWindowSize catches resizes before its subscription is installed', async (t: TestContext) => {
	const stdout = createStdout(100);
	stdout.rows = 40;
	let initialSize: string | undefined;

	function Test() {
		const {columns, rows} = useWindowSize();
		initialSize ??= `${columns}x${rows}`;

		useLayoutEffect(() => {
			stdout.columns = 60;
			stdout.rows = 20;
			stdout.emit('resize');
		}, []);

		return (
			<Text>
				{columns}x{rows}
			</Text>
		);
	}

	const {unmount, waitUntilRenderFlush} = render(<Test />, {
		stdout,
		debug: true,
	});
	t.after(() => {
		unmount();
	});
	await waitUntilRenderFlush();

	t.assert.strictEqual(initialSize, '100x40');
	t.assert.strictEqual(stdout.get(), '60x20');
});

test('useWindowSize returns current terminal dimensions and updates on resize', async (t: TestContext) => {
	const stdout = createStdout(100);
	(stdout as any).rows = 40;

	function Test() {
		const {columns, rows} = useWindowSize();
		return (
			<Text>
				{columns}x{rows}
			</Text>
		);
	}

	const {waitUntilRenderFlush} = render(<Test />, {stdout, interactive: true});
	await waitUntilRenderFlush();

	t.assert.ok(stripAnsi(getWriteContents(stdout).at(-1)!).includes('100x40'));

	(stdout as any).columns = 60;
	(stdout as any).rows = 20;
	stdout.emit('resize');
	await delay(100);

	t.assert.ok(stripAnsi(getWriteContents(stdout).at(-1)!).includes('60x20'));
});

for (const isConcurrent of [false, true]) {
	for (const isIncremental of [false, true]) {
		test(`useWindowSize paints only the new layout on width decrease (concurrent: ${String(isConcurrent)}, incremental: ${String(isIncremental)})`, async (t: TestContext) => {
			const stdout = createStdout(40);
			stdout.rows = 6;

			function Example() {
				const {columns} = useWindowSize();
				return <Text>{columns >= 40 ? 'wide' : 'narrow'}</Text>;
			}

			const {unmount, waitUntilRenderFlush} = render(<Example />, {
				stdout,
				interactive: true,
				alternateScreen: true,
				concurrent: isConcurrent,
				incrementalRendering: isIncremental,
			});
			t.after(unmount);
			await waitUntilRenderFlush();
			t.assert.ok(stripAnsi(stdout.getWrites().join('')).includes('wide'));

			const before = stdout.getWrites().length;
			stdout.columns = 30;
			stdout.emit('resize');
			await waitUntilRenderFlush();

			t.assert.strictEqual(
				stripAnsi(writesAfter(stdout, before).join('')),
				'narrow\n',
			);
		});
	}

	test(`useWindowSize paints a burst of resizes once at the final width (concurrent: ${String(isConcurrent)})`, async (t: TestContext) => {
		const stdout = createStdout(100);
		const commits: number[] = [];
		let paints = 0;

		function Example() {
			const {columns} = useWindowSize();
			useLayoutEffect(() => {
				commits.push(columns);
			});
			return <Text>{columns}</Text>;
		}

		const {unmount, waitUntilRenderFlush} = render(<Example />, {
			stdout,
			interactive: true,
			concurrent: isConcurrent,
			onRender() {
				paints++;
			},
		});
		t.after(unmount);
		await waitUntilRenderFlush();

		commits.length = 0;
		paints = 0;
		const before = stdout.getWrites().length;
		for (let columns = 99; columns >= 90; columns--) {
			stdout.columns = columns;
			stdout.emit('resize');
		}

		await waitUntilRenderFlush();
		t.assert.deepStrictEqual(commits, [90]);
		t.assert.strictEqual(paints, 1);
		t.assert.strictEqual(
			stripAnsi(writesAfter(stdout, before).join('')),
			'90\n',
		);
	});
}

const currentScreen = (stdout: FakeStdout) =>
	reconstructTerminalLines(
		stdout.getWrites().join('').replaceAll('\n', '\r\n'),
		stdout.rows,
	).filter(Boolean);

test('useWindowSize still receives resizes while Suspense hides the component', async (t: TestContext) => {
	const stdout = createStdout(80);
	stdout.rows = 10;
	const pending = new Promise<never>(() => {});

	function Example() {
		const {columns} = useWindowSize();
		if (columns < 60) {
			use(pending);
		}

		return <Text>{columns}</Text>;
	}

	const {unmount, waitUntilRenderFlush} = render(
		<Suspense fallback={<Text>Loading</Text>}>
			<Example />
		</Suspense>,
		{stdout, interactive: true, concurrent: true},
	);
	t.after(unmount);
	await waitUntilRenderFlush();
	t.assert.deepStrictEqual(currentScreen(stdout), ['80']);

	stdout.columns = 40;
	stdout.emit('resize');
	await waitUntilRenderFlush();
	t.assert.deepStrictEqual(currentScreen(stdout), ['Loading']);

	stdout.columns = 90;
	stdout.emit('resize');
	await waitUntilRenderFlush();
	t.assert.deepStrictEqual(currentScreen(stdout), ['90']);
});

test('useWindowSize does not repaint after an effect clears the resized frame', async (t: TestContext) => {
	const stdout = createStdout(80);
	stdout.rows = 10;
	let clear = () => {};

	function Example() {
		const {columns} = useWindowSize();
		useEffect(() => {
			if (columns === 40) {
				clear();
			}
		}, [columns]);

		return <Text>{columns}</Text>;
	}

	const instance = render(<Example />, {stdout, interactive: true});
	t.after(instance.unmount);
	clear = instance.clear;
	await instance.waitUntilRenderFlush();
	t.assert.deepStrictEqual(currentScreen(stdout), ['80']);

	stdout.columns = 40;
	stdout.emit('resize');
	await instance.waitUntilRenderFlush();

	t.assert.deepStrictEqual(currentScreen(stdout), []);
});

test('useWindowSize restores a clipped frame when the alternate screen grows', async (t: TestContext) => {
	const stdout = createStdout(40);
	stdout.rows = 2;

	function Example() {
		const {columns} = useWindowSize();
		return <Text>{`${columns} columns\nsecond\nthird`}</Text>;
	}

	const {unmount, waitUntilRenderFlush} = render(<Example />, {
		stdout,
		interactive: true,
		alternateScreen: true,
	});
	t.after(unmount);
	await waitUntilRenderFlush();

	const before = stdout.getWrites().length;
	stdout.rows = 3;
	stdout.emit('resize');
	await waitUntilRenderFlush();

	t.assert.strictEqual(
		stripAnsi(writesAfter(stdout, before).join('')),
		'40 columns\nsecond\nthird',
	);
});

test('useWindowSize removes resize listener on unmount', async (t: TestContext) => {
	const stdout = createStdout(100);
	(stdout as any).rows = 24;

	function Test() {
		const {columns, rows} = useWindowSize();
		return (
			<Text>
				{columns}x{rows}
			</Text>
		);
	}

	const initialListenerCount = stdout.listenerCount('resize');
	const {unmount, waitUntilRenderFlush} = render(<Test />, {stdout});
	await waitUntilRenderFlush();

	t.assert.ok(stdout.listenerCount('resize') > initialListenerCount);
	unmount();

	t.assert.strictEqual(stdout.listenerCount('resize'), initialListenerCount);
});

// eslint-disable-next-line node-test/require-assertion -- Passes when the resize does not throw.
test('useWindowSize does not crash when resize fires after unmount', async () => {
	const stdout = createStdout(100);
	(stdout as any).rows = 24;

	function Test() {
		const {columns, rows} = useWindowSize();
		return (
			<Text>
				{columns}x{rows}
			</Text>
		);
	}

	const {unmount, waitUntilRenderFlush} = render(<Test />, {stdout});
	await waitUntilRenderFlush();
	unmount();

	stdout.emit('resize');
	await delay(50);
});

test('useWindowSize falls back to a positive column count when stdout.columns is 0', async (t: TestContext) => {
	const stdout = createStdout(0);
	let capturedColumns = -1;

	function Test() {
		const {columns} = useWindowSize();
		capturedColumns = columns;
		return <Text>{columns}</Text>;
	}

	const {waitUntilRenderFlush} = render(<Test />, {stdout});
	await waitUntilRenderFlush();

	t.assert.ok(capturedColumns > 0);
});

test('useWindowSize falls back to terminal-size rows when stdout.rows is missing', async (t: TestContext) => {
	const stdout = createStdout(0);
	let capturedRows = -1;
	const originalColumns = process.env.COLUMNS;
	const originalLines = process.env.LINES;
	const originalProcessStdoutColumns = process.stdout.columns;
	const originalProcessStdoutRows = process.stdout.rows;
	const originalProcessStderrColumns = process.stderr.columns;
	const originalProcessStderrRows = process.stderr.rows;

	t.after(() => {
		process.env.COLUMNS = originalColumns;
		process.env.LINES = originalLines;
		process.stdout.columns = originalProcessStdoutColumns;
		process.stdout.rows = originalProcessStdoutRows;
		process.stderr.columns = originalProcessStderrColumns;
		process.stderr.rows = originalProcessStderrRows;
	});

	// eslint-disable-next-line node-test/no-process-env-mutation -- Restored in `t.after()`.
	process.env.COLUMNS = '123';
	// eslint-disable-next-line node-test/no-process-env-mutation -- Restored in `t.after()`.
	process.env.LINES = '45';
	process.stdout.columns = 0;
	process.stdout.rows = 0;
	process.stderr.columns = 0;
	process.stderr.rows = 0;
	delete (stdout as any).rows;

	function Test() {
		const {rows} = useWindowSize();
		capturedRows = rows;
		return <Text>{rows}</Text>;
	}

	const {waitUntilRenderFlush} = render(<Test />, {stdout});
	await waitUntilRenderFlush();

	t.assert.strictEqual(capturedRows, 45);
});

for (const isTty of [false, true]) {
	test(`resolve the terminal-size fallback once per stream instead of on every render (isTTY: ${String(isTty)})`, async (t: TestContext) => {
		const stdout = createStdout(0, isTty);
		const originalColumns = process.env.COLUMNS;
		const originalLines = process.env.LINES;
		const originalProcessStdoutColumns = process.stdout.columns;
		const originalProcessStdoutRows = process.stdout.rows;
		const originalProcessStderrColumns = process.stderr.columns;
		const originalProcessStderrRows = process.stderr.rows;

		t.after(() => {
			process.env.COLUMNS = originalColumns;
			process.env.LINES = originalLines;
			process.stdout.columns = originalProcessStdoutColumns;
			process.stdout.rows = originalProcessStdoutRows;
			process.stderr.columns = originalProcessStderrColumns;
			process.stderr.rows = originalProcessStderrRows;
		});

		// eslint-disable-next-line node-test/no-process-env-mutation -- Restored in `t.after()`.
		process.env.COLUMNS = '30';
		// eslint-disable-next-line node-test/no-process-env-mutation -- Restored in `t.after()`.
		process.env.LINES = '10';
		process.stdout.columns = 0;
		process.stdout.rows = 0;
		process.stderr.columns = 0;
		process.stderr.rows = 0;

		function Test({label}: {readonly label: string}) {
			return (
				<Box borderStyle="single">
					<Text>{label}</Text>
				</Box>
			);
		}

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<Test label="first" />,
			{stdout, debug: true},
		);
		await waitUntilRenderFlush();

		// eslint-disable-next-line node-test/no-process-env-mutation -- Restored in `t.after()`.
		process.env.COLUMNS = '50';
		rerender(<Test label="second" />);
		await waitUntilRenderFlush();
		unmount();

		const lastFrame = stripAnsi(
			stdout.getWrites().findLast(write => write.includes('second')) ?? '',
		);
		const topBorder =
			lastFrame.split('\n').find(line => line.startsWith('┌')) ?? '';
		t.assert.strictEqual(topBorder.length, 30);
	});
}

test('clear screen when terminal width decreases', async (t: TestContext) => {
	const stdout = createStdout(100);

	function Test() {
		return (
			<Box borderStyle="round">
				<Text>Hello World</Text>
			</Box>
		);
	}

	render(<Test />, {stdout, interactive: true});

	const initialOutput = stripAnsi(getWriteContents(stdout)[0]!);
	t.assert.ok(initialOutput.includes('Hello World'));
	t.assert.ok(initialOutput.includes('╭')); // Box border

	// Decrease width - should trigger clear and rerender
	const writeCount = stdout.getWrites().length;
	stdout.columns = 50;
	stdout.emit('resize');
	await delay(100);

	const writes = writesAfter(stdout, writeCount);
	t.assert.strictEqual(writes[0], ansiEscapes.eraseLines(4));
	t.assert.strictEqual(writes[1], bsu);

	// Verify the output was updated for smaller width
	const lastOutput = stripAnsi(getWriteContents(stdout).at(-1)!);
	t.assert.ok(lastOutput.includes('Hello World'));
	t.assert.ok(lastOutput.includes('╭')); // Box border
	t.assert.notStrictEqual(initialOutput, lastOutput); // Output should change due to width
});

test('no screen clear when terminal width increases', async (t: TestContext) => {
	const stdout = createStdout(50);

	function Test() {
		return (
			<Box borderStyle="round">
				<Text>Test</Text>
			</Box>
		);
	}

	render(<Test />, {stdout, interactive: true});

	const initialOutput = getWriteContents(stdout)[0]!;

	// Increase width - should rerender but not clear
	const writeCount = stdout.getWrites().length;
	stdout.columns = 100;
	stdout.emit('resize');
	await delay(100);

	const writes = writesAfter(stdout, writeCount);
	t.assert.strictEqual(writes[0], bsu);

	const lastOutput = getWriteContents(stdout).at(-1)!;

	t.assert.notStrictEqual(stripAnsi(initialOutput), stripAnsi(lastOutput));
	t.assert.ok(stripAnsi(lastOutput).includes('Test'));
});

test('consecutive width decreases trigger screen clear each time', async (t: TestContext) => {
	const stdout = createStdout(100);

	function Test() {
		return (
			<Box borderStyle="round">
				<Text>Content</Text>
			</Box>
		);
	}

	render(<Test />, {stdout, interactive: true});

	const initialOutput = stripAnsi(getWriteContents(stdout)[0]!);

	// First decrease
	const firstWriteCount = stdout.getWrites().length;
	stdout.columns = 80;
	stdout.emit('resize');
	await delay(100);

	t.assert.strictEqual(
		writesAfter(stdout, firstWriteCount)[0],
		ansiEscapes.eraseLines(4),
	);

	const afterFirstDecrease = stripAnsi(getWriteContents(stdout).at(-1)!);
	t.assert.notStrictEqual(initialOutput, afterFirstDecrease);
	t.assert.ok(afterFirstDecrease.includes('Content'));

	// Second decrease
	const secondWriteCount = stdout.getWrites().length;
	stdout.columns = 60;
	stdout.emit('resize');
	await delay(100);

	t.assert.strictEqual(
		writesAfter(stdout, secondWriteCount)[0],
		ansiEscapes.eraseLines(4),
	);

	const afterSecondDecrease = stripAnsi(getWriteContents(stdout).at(-1)!);
	t.assert.notStrictEqual(afterFirstDecrease, afterSecondDecrease);
	t.assert.ok(afterSecondDecrease.includes('Content'));
});

test('width decrease clears lastOutput to force rerender', async (t: TestContext) => {
	const stdout = createStdout(100);

	function Test() {
		return (
			<Box borderStyle="round">
				<Text>Test Content</Text>
			</Box>
		);
	}

	const {rerender} = render(<Test />, {stdout, interactive: true});

	const initialOutput = stripAnsi(getWriteContents(stdout)[0]!);

	// Decrease width - with a border, this will definitely change the output
	const writeCount = stdout.getWrites().length;
	stdout.columns = 50;
	stdout.emit('resize');
	await delay(100);

	t.assert.strictEqual(
		writesAfter(stdout, writeCount)[0],
		ansiEscapes.eraseLines(4),
	);

	const afterResizeOutput = stripAnsi(getWriteContents(stdout).at(-1)!);

	// Outputs should be different because the border width changed
	t.assert.notStrictEqual(initialOutput, afterResizeOutput);
	t.assert.ok(afterResizeOutput.includes('Test Content'));

	// Now try to rerender with a different component
	rerender(
		<Box borderStyle="round">
			<Text>Updated Content</Text>
		</Box>,
	);
	await delay(100);

	// Verify content was updated
	t.assert.ok(
		stripAnsi(getWriteContents(stdout).at(-1)!).includes('Updated Content'),
	);
});

// Replays the writes on a 10-row terminal below three shell lines, shrinking it to `rows` after the first `writesBeforeResize` writes. Only trailing empty rows are dropped, so a stray blank row inside the output still fails the comparison.
const screenAfterShrink = (
	stdout: FakeStdout,
	writesBeforeResize: number,
	rows: number,
): string[] => {
	const writes = stdout
		.getWrites()
		.map(write => write.replaceAll('\n', '\r\n'));
	const lines = reconstructTerminalLines(
		[
			'shell 0\r\nshell 1\r\nshell 2\r\n',
			...writes.slice(0, writesBeforeResize),
			{rows},
			...writes.slice(writesBeforeResize),
		],
		10,
	);

	while (lines.at(-1) === '') {
		lines.pop();
	}

	return lines;
};

const shell = ['shell 0', 'shell 1', 'shell 2'];
const letters = ['A', 'B', 'C', 'D', 'E', 'F'];

function Frame({
	suffix = '',
	cursorY,
}: {
	readonly suffix?: string;
	readonly cursorY: number | undefined;
}) {
	const {setCursorPosition} = useCursor();
	setCursorPosition(cursorY === undefined ? undefined : {x: 0, y: cursorY});

	return (
		<Box flexDirection="column">
			{letters.map(letter => (
				<Text key={letter}>{letter + suffix}</Text>
			))}
		</Box>
	);
}

function StaticFrame({items}: {readonly items: string[]}) {
	return (
		<>
			<Static items={items}>{item => <Text key={item}>{item}</Text>}</Static>
			<Frame cursorY={0} />
		</>
	);
}

const lines = Array.from({length: 6}, (_, index) => `line ${index}`);
const frame = lines.join('\n');

function SixLines() {
	return (
		<Box flexDirection="column">
			{lines.map(line => (
				<Text key={line}>{line}</Text>
			))}
		</Box>
	);
}

for (const isIncrementalRendering of [false, true]) {
	const mode = isIncrementalRendering ? ' (incremental)' : '';
	const name = isIncrementalRendering ? 'incremental' : 'standard';

	for (const {cursorY, rows} of [
		{cursorY: 0, rows: 8},
		// The cursor has fewer rows below it than the shrink removes, so the terminal also scrolls the top off.
		{cursorY: 4, rows: 7},
	]) {
		test(`rows shrink with a cursor above the output bottom keeps lines above the frame - cursor row ${cursorY}, ${rows} rows${mode}`, async (t: TestContext) => {
			const stdout = createStdout(100);
			stdout.rows = 10;

			const {rerender, unmount, waitUntilRenderFlush} = render(
				<Frame cursorY={cursorY} />,
				{
					stdout,
					incrementalRendering: isIncrementalRendering,
					interactive: true,
				},
			);
			t.after(() => {
				unmount();
			});
			await waitUntilRenderFlush();

			const writesBeforeResize = stdout.getWrites().length;
			stdout.rows = rows;
			stdout.emit('resize');
			await waitUntilRenderFlush();

			// The shrink drops the frame rows below the cursor, so they have to be repainted right away.
			t.assert.deepStrictEqual(
				screenAfterShrink(stdout, writesBeforeResize, rows),
				[...shell, ...letters],
			);

			rerender(<Frame suffix="!" cursorY={cursorY} />);
			await waitUntilRenderFlush();

			t.assert.deepStrictEqual(
				screenAfterShrink(stdout, writesBeforeResize, rows),
				[...shell, ...letters.map(letter => letter + '!')],
			);
		});
	}

	test(`rows shrink below a cursor leaves no stale frame rows in scrollback${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 8;

		const {unmount, waitUntilRenderFlush} = render(<Frame cursorY={4} />, {
			stdout,
			incrementalRendering: isIncrementalRendering,
			interactive: true,
		});
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		const writesBeforeResize = stdout.getWrites().length;
		stdout.rows = 5;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		// The shrink drops the rows below the cursor, which keeps its row and leaves the frame's top row on the top row. The erase has to reach that row, or the redraw pushes the rows it left behind into scrollback. The redrawn frame is one row taller than the viewport, so only its top row scrolls there.
		const writes = stdout
			.getWrites()
			.map(write => write.replaceAll('\n', '\r\n'));
		const terminalLines = reconstructTerminalLines(
			[
				...writes.slice(0, writesBeforeResize),
				{rows: 5},
				...writes.slice(writesBeforeResize),
			],
			8,
		);
		t.assert.deepStrictEqual(terminalLines.slice(0, -5), ['A']);
		t.assert.deepStrictEqual(terminalLines.slice(-5), letters.slice(1));
	});

	test(`width and height shrinking together keeps lines above the frame${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {unmount, waitUntilRenderFlush} = render(<Frame cursorY={0} />, {
			stdout,
			interactive: true,
			incrementalRendering: isIncrementalRendering,
		});
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		const writesBeforeResize = stdout.getWrites().length;
		// A width decrease forces a redraw on its own; pairing it with a height decrease on the same resize event must still use the committed cursor position rather than the frame height to find what to erase.
		stdout.columns = 50;
		stdout.rows = 6;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		t.assert.deepStrictEqual(screenAfterShrink(stdout, writesBeforeResize, 6), [
			...shell,
			...letters,
		]);
	});

	test(`rows shrink right after a commit clears the cursor keeps lines above the frame${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<Frame cursorY={0} />,
			{stdout, incrementalRendering: isIncrementalRendering, interactive: true},
		);
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		// The commit clears the cursor, but its frame is still throttled, so the terminal still shows the cursor when the rows shrink.
		rerender(<Frame cursorY={undefined} />);
		const writesBeforeResize = stdout.getWrites().length;
		stdout.rows = 8;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		t.assert.deepStrictEqual(screenAfterShrink(stdout, writesBeforeResize, 8), [
			...shell,
			...letters,
		]);
	});

	for (const {description, suffix} of [
		{description: 'a changed frame', suffix: '!'},
		// An unchanged frame writes nothing by itself, but it must not use up the shrink before the resize event arrives.
		{description: 'an unchanged frame', suffix: ''},
	]) {
		test(`rows shrink with a cursor shown and ${description} committed before the resize event keeps lines above the frame${mode}`, async (t: TestContext) => {
			const stdout = createStdout(100);
			stdout.rows = 10;

			const {rerender, unmount, waitUntilRenderFlush} = render(
				<Frame cursorY={0} />,
				{
					stdout,
					incrementalRendering: isIncrementalRendering,
					interactive: true,
				},
			);
			t.after(() => {
				unmount();
			});
			await waitUntilRenderFlush();

			// A resize listener added before `render()` runs ahead of Ink's own, so a frame it commits is written while Ink has not handled the event yet.
			const writesBeforeResize = stdout.getWrites().length;
			stdout.rows = 8;
			rerender(<Frame suffix={suffix} cursorY={0} />);
			await waitUntilRenderFlush();

			t.assert.deepStrictEqual(
				screenAfterShrink(stdout, writesBeforeResize, 8),
				[...shell, ...letters.map(letter => letter + suffix)],
			);

			stdout.emit('resize');
			rerender(<Frame suffix="?" cursorY={0} />);
			await waitUntilRenderFlush();

			t.assert.deepStrictEqual(
				screenAfterShrink(stdout, writesBeforeResize, 8),
				[...shell, ...letters.map(letter => letter + '?')],
			);
		});
	}

	test(`rows shrink with a cursor shown and a frame that clears the cursor committed before the resize event keeps lines above the frame${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<Frame cursorY={0} />,
			{
				stdout,
				incrementalRendering: isIncrementalRendering,
				interactive: true,
			},
		);
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		// The cursor that matters is the one on screen, which the previous frame put there, not the one this frame asks for.
		const writesBeforeResize = stdout.getWrites().length;
		stdout.rows = 8;
		rerender(<Frame suffix="!" cursorY={undefined} />);
		await waitUntilRenderFlush();

		t.assert.deepStrictEqual(screenAfterShrink(stdout, writesBeforeResize, 8), [
			...shell,
			...letters.map(letter => letter + '!'),
		]);
	});

	test(`a changed frame with a cursor shown is not erased from the top when the terminal height has not changed${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<Frame cursorY={0} />,
			{
				stdout,
				incrementalRendering: isIncrementalRendering,
				interactive: true,
			},
		);
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		const writesBeforeUpdate = stdout.getWrites().length;
		rerender(<Frame suffix="!" cursorY={0} />);
		await waitUntilRenderFlush();

		t.assert.ok(
			!stdout
				.getWrites()
				.slice(writesBeforeUpdate)
				.join('')
				.includes(ansiEscapes.eraseDown),
		);
	});

	test(`rows shrink with a cursor shown and a frame committed before the resize event redraws the alternate screen${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<Frame cursorY={0} />,
			{
				stdout,
				incrementalRendering: isIncrementalRendering,
				interactive: true,
				alternateScreen: true,
			},
		);
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		const writesBeforeResize = stdout.getWrites().length;
		stdout.rows = 8;
		rerender(<Frame suffix="!" cursorY={0} />);
		await waitUntilRenderFlush();

		// Every row of the alternate screen is Ink's, so the frame is redrawn from the top of the screen there.
		const written = stdout.getWrites().slice(writesBeforeResize).join('');
		t.assert.ok(written.includes(homeAndEraseDown));
		t.assert.ok(
			written.includes(letters.map(letter => letter + '!').join('\n')),
		);
	});

	test(`rows shrink with a cursor shown and <Static> output committed before the resize event keeps lines above the frame${mode}`, async (t: TestContext) => {
		const stdout = createStdout(100);
		stdout.rows = 10;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<StaticFrame items={['static 0']} />,
			{stdout, incrementalRendering: isIncrementalRendering, interactive: true},
		);
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		const writesBeforeResize = stdout.getWrites().length;
		stdout.rows = 8;
		rerender(<StaticFrame items={['static 0', 'static 1']} />);
		await waitUntilRenderFlush();
		stdout.emit('resize');
		await waitUntilRenderFlush();

		t.assert.deepStrictEqual(screenAfterShrink(stdout, writesBeforeResize, 8), [
			...shell,
			'static 0',
			'static 1',
			...letters,
		]);
	});

	test(`${name} rendering - erases and rewrites the frame when the terminal height shrinks onto it`, async (t: TestContext) => {
		const stdout = createStdout(40);
		stdout.rows = 10;

		const {unmount, waitUntilRenderFlush} = render(<SixLines />, {
			stdout,
			interactive: true,
			incrementalRendering: isIncrementalRendering,
		});
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		t.assert.strictEqual(getWriteContents(stdout).at(-1), frame + '\n');
		const writesBefore = getWriteContents(stdout).length;

		// The frame now exactly fills the viewport, so it loses its trailing newline while every visible line stays the same. The terminal scrolled the top row away when it shrank, so moving the cursor over unchanged lines is not enough.
		stdout.rows = 6;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		t.assert.strictEqual(
			getWriteContents(stdout).slice(writesBefore).join(''),
			homeAndEraseDown + frame,
		);
	});

	function CursorSixLines({cursorRow}: {readonly cursorRow: number}) {
		const {setCursorPosition} = useCursor();
		setCursorPosition({x: 0, y: cursorRow});
		return <SixLines />;
	}

	for (const {description, initialCursorRow, shrink, windowsTodo} of [
		{
			description: 'a custom cursor sits on it',
			initialCursorRow: 0,
			shrink(stdout: FakeStdout) {
				stdout.emit('resize');
			},
		},
		{
			description: 'the same render moves a custom cursor',
			initialCursorRow: 4,
			// Windows keeps the absolute erase for fullscreen frames (#969), so the cursor-relative walk-up that preserves this row is skipped there.
			windowsTodo:
				'On Windows the row above the frame is erased when the same render moves the cursor',
			shrink(_stdout: FakeStdout, rerender: (tree: React.ReactNode) => void) {
				rerender(<CursorSixLines cursorRow={2} />);
			},
		},
	]) {
		test(
			`${name} rendering - keeps content above the frame when the terminal height shrinks onto it and ${description}`,
			{todo: process.platform === 'win32' && windowsTodo},
			async (t: TestContext) => {
				const stdout = createStdout(40);
				stdout.rows = 10;

				const {unmount, rerender, waitUntilRenderFlush} = render(
					<CursorSixLines cursorRow={initialCursorRow} />,
					{
						stdout,
						incrementalRendering: isIncrementalRendering,
						interactive: true,
					},
				);
				t.after(() => {
					unmount();
				});
				await waitUntilRenderFlush();

				const writesBefore = stdout.getWrites().length;
				stdout.rows = 6;
				shrink(stdout, rerender);
				await waitUntilRenderFlush();

				// The byte stream alone cannot show what a shrink erases, so replay it on a modelled terminal with shell output above the frame.
				const writes = stdout
					.getWrites()
					.map(write => write.replaceAll('\n', '\r\n'));
				const visibleLines = reconstructTerminalLines(
					[
						'shell 0\r\nshell 1\r\nshell 2\r\n',
						...writes.slice(0, writesBefore),
						{rows: 6},
						...writes.slice(writesBefore),
					],
					10,
				);

				t.assert.deepStrictEqual(visibleLines.filter(Boolean), [
					'shell 0',
					'shell 1',
					'shell 2',
					...frame.split('\n'),
				]);
			},
		);
	}

	test(`${name} rendering - writes nothing when the terminal height shrinks and the frame still fits`, async (t: TestContext) => {
		const stdout = createStdout(40);
		stdout.rows = 10;

		const {unmount, waitUntilRenderFlush} = render(<SixLines />, {
			stdout,
			interactive: true,
			incrementalRendering: isIncrementalRendering,
		});
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		t.assert.strictEqual(getWriteContents(stdout).at(-1), frame + '\n');
		const writesBefore = getWriteContents(stdout).length;

		// The terminal only scrolls when the cursor would fall off the bottom, so a frame that still fits stays where it is and the unchanged output is skipped.
		stdout.rows = 8;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		t.assert.deepStrictEqual(getWriteContents(stdout).slice(writesBefore), []);
	});

	test(`${name} rendering - leaves fullscreen without clearing when the terminal height grows`, async (t: TestContext) => {
		const stdout = createStdout(40);
		stdout.rows = 6;

		const {unmount, waitUntilRenderFlush} = render(<SixLines />, {
			stdout,
			interactive: true,
			incrementalRendering: isIncrementalRendering,
		});
		t.after(() => {
			unmount();
		});
		await waitUntilRenderFlush();

		t.assert.strictEqual(getWriteContents(stdout).at(-1), frame);
		const writesBefore = getWriteContents(stdout).length;

		stdout.rows = 10;
		stdout.emit('resize');
		await waitUntilRenderFlush();

		// The frame gains its trailing newline while every line stays the same. A terminal that brings lines back from scrollback as it grows keeps the frame's last line on its last row, so both renderers have to end on a line feed, which scrolls there. `cursorNextLine` does not.
		t.assert.strictEqual(
			getWriteContents(stdout).slice(writesBefore).join(''),
			(isIncrementalRendering
				? ansiEscapes.cursorUp(lines.length - 1) +
					ansiEscapes.cursorNextLine.repeat(lines.length - 1)
				: ansiEscapes.eraseLines(lines.length) + frame) + '\n',
		);
	});

	function CursorLines({
		frameLines,
		cursorRow,
	}: {
		readonly frameLines: string[];
		readonly cursorRow: number | undefined;
	}) {
		const {setCursorPosition} = useCursor();
		setCursorPosition(
			cursorRow === undefined ? undefined : {x: 0, y: cursorRow},
		);
		return (
			<Box flexDirection="column">
				{frameLines.map(line => (
					<Text key={line}>{line}</Text>
				))}
			</Box>
		);
	}

	for (const {frameRows, cursorRow, description} of [
		{frameRows: 6, cursorRow: undefined, description: 'a frame of 6 lines'},
		{frameRows: 8, cursorRow: undefined, description: 'a frame of 8 lines'},
		{
			frameRows: 6,
			cursorRow: 5,
			description: 'a frame of 6 lines with a custom cursor on its last line',
		},
	]) {
		test(`${name} rendering - keeps ${description} in place when the terminal height grows from 6 to 8 rows and brings lines back from scrollback`, async (t: TestContext) => {
			const stdout = createStdout(40);
			stdout.rows = 6;
			const linesOf = (count: number, firstLine = 'line 0') => [
				firstLine,
				...Array.from({length: count - 1}, (_, index) => `line ${index + 1}`),
			];
			const frameOf = (frameLines: string[]) => (
				<CursorLines frameLines={frameLines} cursorRow={cursorRow} />
			);

			const {rerender, unmount, waitUntilRenderFlush} = render(
				frameOf(linesOf(6)),
				{
					stdout,
					interactive: true,
					incrementalRendering: isIncrementalRendering,
				},
			);
			t.after(() => {
				unmount();
			});
			await waitUntilRenderFlush();

			// The 6-line frame gains its trailing newline. The 8-line frame is what an app that sizes its frame from its own resize listener commits before Ink handles the resize: it fills the terminal again, so no trailing newline comes or goes and its new lines follow unchanged ones.
			const writesBeforeResize = stdout.getWrites().length;
			stdout.rows = 8;
			rerender(frameOf(linesOf(frameRows)));
			stdout.emit('resize');
			await waitUntilRenderFlush();

			// The frame filled the 6-row terminal, so the shell lines above it are in scrollback and two of them come back when it grows to 8 rows.
			const screen = (): string[] => {
				const writes = stdout
					.getWrites()
					.map(write => write.replaceAll('\n', '\r\n'));
				const visibleLines = reconstructTerminalLines(
					[
						'shell 0\r\nshell 1\r\nshell 2\r\n',
						...writes.slice(0, writesBeforeResize),
						{rows: 8},
						...writes.slice(writesBeforeResize),
					],
					6,
				);

				while (visibleLines.at(-1) === '') {
					visibleLines.pop();
				}

				return visibleLines;
			};

			t.assert.deepStrictEqual(screen(), [...shell, ...linesOf(frameRows)]);

			// A one-line update lands one row too high if the cursor is not where log-update believes it is.
			rerender(frameOf(linesOf(frameRows, 'updated')));
			await waitUntilRenderFlush();

			t.assert.deepStrictEqual(screen(), [
				...shell,
				...linesOf(frameRows, 'updated'),
			]);
		});
	}

	const sixLinesFrame = (firstLine: string) => (
		<CursorLines frameLines={[firstLine, ...lines.slice(1)]} />
	);

	for (const grownRows of [6, 8]) {
		test(`${name} rendering - repaints a frame that was taller than the alternate screen when the terminal height grows from 4 to ${grownRows} rows`, async (t: TestContext) => {
			const stdout = createStdout(40);
			stdout.rows = 4;

			const {rerender, unmount, waitUntilRenderFlush} = render(
				sixLinesFrame('line 0'),
				{
					stdout,
					interactive: true,
					alternateScreen: true,
					incrementalRendering: isIncrementalRendering,
				},
			);
			t.after(() => {
				unmount();
			});
			await waitUntilRenderFlush();

			const writesBeforeResize = stdout.getWrites().length;
			stdout.rows = grownRows;
			stdout.emit('resize');
			await waitUntilRenderFlush();

			// The alternate screen has no scrollback, so the two lines that scrolled off the 4-row terminal do not come back when it grows. The reducer would bring them back, so carry only its viewport over the resize.
			const screen = (): string[] => {
				const writes = stdout
					.getWrites()
					.map(write => write.replaceAll('\n', '\r\n'));
				const viewport = reconstructTerminalLines(
					writes.slice(0, writesBeforeResize),
					4,
				).slice(-4);

				return reconstructTerminalLines(
					[
						viewport.join('\r\n'),
						{rows: grownRows},
						...writes.slice(writesBeforeResize),
					],
					4,
				).filter(line => line !== '');
			};

			t.assert.deepStrictEqual(screen(), lines);

			// A one-line update lands on the wrong row if the frame is not where log-update believes it is.
			rerender(sixLinesFrame('updated'));
			await waitUntilRenderFlush();

			t.assert.deepStrictEqual(screen(), ['updated', ...lines.slice(1)]);
		});
	}
}

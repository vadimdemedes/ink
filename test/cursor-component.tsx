import test, {type TestContext} from 'node:test';
import React, {Suspense, useEffect, useState} from 'react';
import ansiEscapes from 'ansi-escapes';
import delay from 'delay';
import stripAnsi from 'strip-ansi';
import ansiStyles from 'ansi-styles';
import chalk from 'chalk';
import {
	render,
	Box,
	Text,
	useInput,
	useStdout,
	useStderr,
	Cursor,
	type CursorPosition,
	renderToString,
	Transform,
	Static,
	useCursor,
} from '../src/index.js';
import {homeAndEraseDown} from '../src/ink.js';
import {createStdin, emitReadable} from './helpers/create-stdin.js';
import createStdout, {type FakeStdout} from './helpers/create-stdout.js';
import {act} from './helpers/act.js';
import {reconstructTerminalLines} from './helpers/reconstruct-terminal.js';

const showCursorEscape = '\u{1B}[?25h';
const hideCursorEscape = '\u{1B}[?25l';

const getWriteCalls = (stream: NodeJS.WriteStream): string[] => {
	const writes: string[] = [];
	for (let i = 0; i < (stream.write as any).callCount; i++) {
		// eslint-disable-next-line @typescript-eslint/no-unsafe-call
		writes.push((stream.write as any).getCall(i).args[0] as string);
	}

	return writes;
};

const waitForCondition = async (
	isConditionMet: () => boolean,
): Promise<void> => {
	if (isConditionMet()) {
		return;
	}

	const timeoutMs = 2000;
	const intervalMs = 10;
	const maxAttempts = Math.ceil(timeoutMs / intervalMs);

	await new Promise<void>((resolve, reject) => {
		let attempts = 0;
		const interval = setInterval(() => {
			try {
				if (isConditionMet()) {
					clearInterval(interval);
					resolve();
					return;
				}
			} catch (error) {
				clearInterval(interval);
				reject(
					error instanceof Error ? error : new Error('Condition check threw'),
				);
				return;
			}

			attempts++;
			if (!(attempts >= maxAttempts)) {
				return;
			}

			clearInterval(interval);
			reject(new Error(`Condition was not met in ${timeoutMs}ms`));
		}, intervalMs);
	});
};

type InteractiveRenderOptions = {
	stdoutColumns?: number;
};
type InteractiveRenderProps = {
	rerender: (component: React.ReactNode) => Promise<void>;
	waitUntilRenderFlush: () => Promise<void>;
	stdin: NodeJS.WriteStream;
	stdout: FakeStdout;
	getLastCursor: () => CursorPosition | undefined;
	getWriteCallsString: () => string;
	getLastTrimmedRender: () => string;
};
type InteractiveRenderHandler = (
	props: InteractiveRenderProps,
) => Promise<void> | void;

async function withInteractiveRender(
	node: React.ReactNode,
	handler: InteractiveRenderHandler,
): Promise<void>;
async function withInteractiveRender(
	node: React.ReactNode,
	options: InteractiveRenderOptions,
	handler: InteractiveRenderHandler,
): Promise<void>;
async function withInteractiveRender(
	node: React.ReactNode,
	optionsOrHandler: InteractiveRenderHandler | InteractiveRenderOptions,
	providedHandler?: InteractiveRenderHandler,
) {
	const options =
		providedHandler === undefined
			? {}
			: (optionsOrHandler as InteractiveRenderOptions);
	const handler =
		providedHandler ?? (optionsOrHandler as InteractiveRenderHandler);

	const stdout = createStdout(options.stdoutColumns ?? 5);
	const stdin = createStdin();

	// Ensure any Text style params are respected:
	const oldChalkLevel = chalk.level;
	chalk.level = 3;

	let lastCursor: CursorPosition | undefined;
	const onCursorUpdated = (cursor: CursorPosition | undefined) => {
		lastCursor = cursor;
	};

	const {unmount, rerender, waitUntilRenderFlush, waitUntilExit} = render(
		node,
		{
			stdout,
			stdin,
			onCursorUpdated,
			interactive: true,
		},
	);

	// Errors thrown during commit (eg: from cursor effects) are caught by
	// Ink's ErrorBoundary and surface as an exit error; capture it so tests
	// fail loudly instead of just seeing a missing cursor.
	let exitError: unknown;
	let didExitWithError = false;
	void waitUntilExit().catch((error: unknown) => {
		exitError = error;
		didExitWithError = true;
	});
	const throwIfExitedWithError = async () => {
		await delay(0);
		if (didExitWithError) {
			throw exitError;
		}
	};

	const getWriteCallsString = () => getWriteCalls(stdout).join('');
	const rerenderWithWait = async (component: React.ReactNode) => {
		rerender(component);
		await waitUntilRenderFlush();
		await throwIfExitedWithError();
	};

	try {
		await waitUntilRenderFlush();
		await handler({
			rerender: rerenderWithWait,
			waitUntilRenderFlush,
			stdin,
			stdout,
			getLastCursor: () => lastCursor,
			getWriteCallsString,
			getLastTrimmedRender: () => stripAnsi(getWriteCallsString()).trim(),
		});
		await throwIfExitedWithError();
	} finally {
		chalk.level = oldChalkLevel;
		unmount();
	}
}

type InputAppProps = {
	readonly initialText?: string;
	readonly offset?: number;
};

function InputApp({initialText = '', offset}: InputAppProps) {
	const [text, setText] = useState(initialText);

	useInput((input, key) => {
		if (key.backspace || key.delete) {
			setText(previous => previous.slice(0, -1));
			return;
		}

		if (input !== '' && !key.ctrl && !key.meta) {
			setText(previous => previous + input);
		}
	});

	let before = text;
	let after = null;
	if (offset !== undefined) {
		before = text.slice(0, offset);
		after = text.slice(offset);
	}

	return (
		<Box>
			<Text>
				{`> ${before}`}
				<Cursor />
				{after}
			</Text>
		</Box>
	);
}

test('cursor is shown at specified position after render', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	const {unmount} = render(<InputApp />, {stdout, stdin, interactive: true});
	await delay(50);

	// With isTTY=true, cli-cursor writes cursor escape sequences as separate
	// stdout.write calls (synchronized output wrappers), so we check the
	// combined output of the first render rather than a single firstCall.
	const firstRenderOutput = getWriteCalls(stdout).join('');
	// Cursor should be shown at x=2 (after "> ")
	t.assert.ok(
		firstRenderOutput.includes(showCursorEscape),
		'cursor should be visible after first render',
	);
	t.assert.ok(
		firstRenderOutput.includes(ansiEscapes.cursorTo(2)),
		'cursor should be at column 2',
	);

	unmount();
});

test('cursor is not hidden by useEffect after first render', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	const {unmount} = render(<InputApp />, {stdout, stdin, interactive: true});
	await delay(50);

	// Check all writes after the first render — none should be a bare hideCursorEscape
	// that would undo the showCursorEscape from log-update.
	// The last write to stdout should contain showCursorEscape (from log-update),
	// not be followed by a separate hideCursorEscape write from App.tsx useEffect.
	const output = getWriteCalls(stdout).join('');
	const lastShowIndex = output.lastIndexOf(showCursorEscape);
	const lastHideIndex = output.lastIndexOf(hideCursorEscape);

	t.assert.ok(
		lastShowIndex > lastHideIndex,
		'last cursor visibility change should be SHOW, not HIDE',
	);

	unmount();
});

test('cursor follows text input', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	const {unmount} = render(<InputApp />, {stdout, stdin, interactive: true});
	await delay(50);

	emitReadable(stdin, 'a');
	await delay(50);

	// With isTTY=true, stdout.get() (lastCall) may be a synchronized output
	// wrapper rather than the render content, so check all writes combined.
	const allOutput = getWriteCalls(stdout).join('');
	// After typing 'a', cursor should be at x=3 ("> a" = 3 chars)
	t.assert.ok(allOutput.includes(showCursorEscape));
	t.assert.ok(
		allOutput.includes(ansiEscapes.cursorTo(3)),
		'cursor should move to column 3 after typing "a"',
	);

	unmount();
});

test('cursor moves on space input even when output is identical', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	const {unmount} = render(<InputApp />, {stdout, stdin, interactive: true});
	await delay(50);

	emitReadable(stdin, 'a');
	await delay(50);
	// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
	const afterA = (stdout.write as any).callCount;

	emitReadable(stdin, ' ');
	await delay(50);

	// Space adds to text, cursor should move even if Ink output looks the same (padded)
	t.assert.ok(
		(stdout.write as any).callCount > afterA,
		'should write to stdout after space input',
	);

	// With isTTY=true, stdout.get() (lastCall) may be a synchronized output
	// wrapper rather than the render content, so check all writes combined.
	const allOutput = getWriteCalls(stdout).join('');
	// After "a ", cursor should be at x=4
	t.assert.ok(
		allOutput.includes(ansiEscapes.cursorTo(4)),
		'cursor should be at column 4 after "a "',
	);

	unmount();
});

test('cursor is cleared when component using <Cursor /> unmounts', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	function CursorChild() {
		return (
			<Text>
				child
				<Cursor />
			</Text>
		);
	}

	function Parent() {
		const [showChild, setShowChild] = useState(true);

		useInput((_input, key) => {
			if (key.return) {
				setShowChild(false);
			}
		});

		return <Box>{showChild ? <CursorChild /> : <Text>no cursor</Text>}</Box>;
	}

	const {unmount} = render(<Parent />, {stdout, stdin, interactive: true});
	await delay(50);

	// With isTTY=true, cli-cursor writes cursor escape sequences as separate
	// stdout.write calls, so check the combined initial render output.
	const initialRenderOutput = getWriteCalls(stdout).join('');
	t.assert.ok(
		initialRenderOutput.includes(showCursorEscape),
		'cursor should be visible initially',
	);

	const writesBeforeEnter = (stdout.write as any).callCount as number;

	// Unmount the child by pressing Enter
	emitReadable(stdin, '\r');
	await delay(50);

	// After child unmounts, cursor position should be cleared.
	// Only look at writes after the initial render to avoid counting
	// the initial render's cursor sequences.
	const outputAfterChildUnmount = getWriteCalls(stdout)
		.slice(writesBeforeEnter)
		.join('');
	const lastShowIndex = outputAfterChildUnmount.lastIndexOf(showCursorEscape);
	const lastHideIndex = outputAfterChildUnmount.lastIndexOf(hideCursorEscape);
	t.assert.ok(
		lastHideIndex > lastShowIndex,
		'cursor should be hidden after child with <Cursor> unmounts',
	);

	unmount();
});

test('cursor position does not leak from suspended concurrent render to fallback', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	const {promise, resolve: resolvePromise} = Promise.withResolvers<void>();

	let isSuspended = true;

	function CursorChild() {
		if (isSuspended) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw promise;
		}

		return (
			<Text>
				loaded
				<Cursor />
			</Text>
		);
	}

	function Test() {
		return (
			<Suspense fallback={<Text>loading</Text>}>
				<CursorChild />
			</Suspense>
		);
	}

	await act(async () => {
		render(<Test />, {stdout, stdin, concurrent: true, interactive: true});
	});

	const fallbackOutput = getWriteCalls(stdout).join('');
	t.assert.ok(fallbackOutput.includes('loading'));
	t.assert.strictEqual(
		fallbackOutput.includes(showCursorEscape),
		false,
		'fallback output should not contain show cursor escape from suspended concurrent render',
	);

	// Cleanup: resolve promise and unmount
	isSuspended = false;
	resolvePromise();
	await act(async () => {
		await delay(50);
	});
});

test('screen does not scroll up on subsequent renders', async (t: TestContext) => {
	const stdout = createStdout();
	const stdin = createStdin();

	function MultiLineApp() {
		const [text, setText] = useState('');

		useInput((input, key) => {
			if (input !== '' && !key.ctrl && !key.meta) {
				setText(previous => previous + input);
			}
		});

		return (
			<Box flexDirection="column">
				<Text>Header</Text>
				<Text>
					{`> ${text}`}
					<Cursor />
				</Text>
			</Box>
		);
	}

	const {unmount} = render(<MultiLineApp />, {
		stdout,
		stdin,
		interactive: true,
	});
	await delay(50);

	const writesBeforeInput = (stdout.write as any).callCount as number;

	emitReadable(stdin, 'x');
	await delay(50);

	// With isTTY=true, stdout.get() (lastCall) may be a synchronized output
	// wrapper rather than the render content, so check writes from the
	// second render combined.
	const secondRenderOutput = getWriteCalls(stdout)
		.slice(writesBeforeInput)
		.join('');
	// When cursor was at y=1 (line 1), next render should first cursorDown to bottom,
	// then erase. The write should contain cursorDown to return to bottom.
	// It should NOT just erase from cursor position (which would scroll screen up).
	t.assert.ok(
		secondRenderOutput.includes(hideCursorEscape),
		'should hide cursor before erase',
	);
	// The write should include the new text
	t.assert.ok(
		secondRenderOutput.includes('x'),
		'should contain the typed character',
	);

	unmount();
});

function StdoutWriteApp() {
	const {write} = useStdout();

	useEffect(() => {
		write('from stdout hook\n');
	}, [write]);

	return (
		<Text>
			He
			<Cursor />
			llo
		</Text>
	);
}

function StderrWriteApp() {
	const {write} = useStderr();

	useEffect(() => {
		write('from stderr hook\n');
	}, [write]);

	return (
		<Text>
			He
			<Cursor />
			llo
		</Text>
	);
}

type HookWriteCase = {
	readonly testName: string;
	readonly App: () => React.JSX.Element;
	readonly includeStderr?: boolean;
	readonly assertTargetWrite: (
		t: TestContext,
		output: string,
		stderr: NodeJS.WriteStream | undefined,
	) => void;
};

const hookWriteCases: HookWriteCase[] = [
	{
		testName: 'cursor remains visible after useStdout().write()',
		App: StdoutWriteApp,
		assertTargetWrite(t: TestContext, output) {
			t.assert.ok(output.includes('from stdout hook'));
		},
	},
	{
		testName: 'cursor remains visible after useStderr().write()',
		App: StderrWriteApp,
		includeStderr: true,
		assertTargetWrite(t: TestContext, _output, stderr) {
			t.assert.strictEqual((stderr?.write as any)?.called, true);
		},
	},
];

for (const testCase of hookWriteCases) {
	test(testCase.testName, async (t: TestContext) => {
		const stdout = createStdout();
		const stdin = createStdin();
		const stderr = testCase.includeStderr ? createStdout() : undefined;

		const {unmount} = render(
			<testCase.App />,
			stderr
				? {stdout, stderr, stdin, interactive: true}
				: {stdout, stdin, interactive: true},
		);
		await delay(50);

		const output = getWriteCalls(stdout).join('');
		const lastShowIndex = output.lastIndexOf(showCursorEscape);
		const lastHideIndex = output.lastIndexOf(hideCursorEscape);

		testCase.assertTargetWrite(t, output, stderr);
		t.assert.ok(
			lastShowIndex > lastHideIndex,
			'last cursor visibility escape should be show after hook write',
		);

		unmount();
	});
}

function DebugStdoutWriteApp() {
	const {write} = useStdout();

	useEffect(() => {
		write('from stdout hook\n');
	}, [write]);

	return <Text>Hello</Text>;
}

function DebugStderrWriteApp() {
	const {write} = useStderr();

	useEffect(() => {
		write('from stderr hook\n');
	}, [write]);

	return <Text>Hello</Text>;
}

test('debug mode: useStdout().write() replays latest frame', async (t: TestContext) => {
	const stdout = createStdout();
	const {unmount} = render(<DebugStdoutWriteApp />, {stdout, debug: true});
	await waitForCondition(() =>
		getWriteCalls(stdout).some(write =>
			write.includes('from stdout hook\nHello'),
		),
	);

	const writes = getWriteCalls(stdout);
	const hookWrite = writes.find(write =>
		write.includes('from stdout hook\nHello'),
	);

	t.assert.notStrictEqual(hookWrite, undefined);
	t.assert.strictEqual(writes.includes(''), false);

	unmount();
});

test('debug mode: useStdout().write() does not leak into stderr', async (t: TestContext) => {
	const stdout = createStdout();
	const stderr = createStdout();
	const {unmount} = render(<DebugStdoutWriteApp />, {
		stdout,
		stderr,
		debug: true,
	});
	await waitForCondition(() =>
		getWriteCalls(stdout).some(write =>
			write.includes('from stdout hook\nHello'),
		),
	);

	const stderrWrites = getWriteCalls(stderr);
	t.assert.strictEqual(
		stderrWrites.some(write => write.includes('from stdout hook\n')),
		false,
	);
	t.assert.strictEqual(
		stderrWrites.some(write => write.includes('Hello')),
		false,
	);
	t.assert.strictEqual(stderrWrites.includes(''), false);

	unmount();
});

test('debug mode: useStderr().write() replays latest frame without empty writes', async (t: TestContext) => {
	const stdout = createStdout();
	const stderr = createStdout();
	const {unmount} = render(<DebugStderrWriteApp />, {
		stdout,
		stderr,
		debug: true,
	});
	await waitForCondition(() =>
		getWriteCalls(stderr).some(write => write.includes('from stderr hook\n')),
	);
	await waitForCondition(() => getWriteCalls(stdout).length > 1);

	const stdoutWrites = getWriteCalls(stdout);
	const stderrWrites = getWriteCalls(stderr);
	const stdoutWritesAfterInitialRender = stdoutWrites.slice(1);

	t.assert.ok(stderrWrites.some(write => write.includes('from stderr hook\n')));
	t.assert.strictEqual(
		stderrWrites.some(write => write.includes('Hello')),
		false,
	);
	t.assert.ok(stdoutWritesAfterInitialRender.length > 0);
	t.assert.ok(
		stdoutWritesAfterInitialRender.some(write => write.includes('Hello')),
	);
	t.assert.strictEqual(
		stdoutWritesAfterInitialRender.some(write =>
			write.includes('from stderr hook\n'),
		),
		false,
	);
	t.assert.strictEqual(stdoutWrites.includes(''), false);
	t.assert.strictEqual(stderrWrites.includes(''), false);

	unmount();
});

function DebugStderrWriteAfterRerenderApp() {
	const [text, setText] = useState('Initial');
	const {write} = useStderr();

	useEffect(() => {
		setText('Updated');
	}, []);

	useEffect(() => {
		if (text === 'Updated') {
			write('from stderr hook\n');
		}
	}, [text, write]);

	return <Text>{text}</Text>;
}

function DebugStdoutWriteAfterRerenderApp() {
	const [text, setText] = useState('Initial');
	const {write} = useStdout();

	useEffect(() => {
		setText('Updated');
	}, []);

	useEffect(() => {
		if (text === 'Updated') {
			write('from stdout hook\n');
		}
	}, [text, write]);

	return <Text>{text}</Text>;
}

test('debug mode: useStdout().write() replays rerendered frame', async (t: TestContext) => {
	const stdout = createStdout();
	const {unmount} = render(<DebugStdoutWriteAfterRerenderApp />, {
		stdout,
		debug: true,
	});
	await waitForCondition(() =>
		getWriteCalls(stdout).some(write =>
			write.includes('from stdout hook\nUpdated'),
		),
	);

	const stdoutWrites = getWriteCalls(stdout);

	t.assert.ok(
		stdoutWrites.some(write => write.includes('from stdout hook\nUpdated')),
	);
	t.assert.strictEqual(
		stdoutWrites.some(write => write.includes('from stdout hook\nInitial')),
		false,
	);
	t.assert.strictEqual(stdoutWrites.includes(''), false);

	unmount();
});

test('debug mode: useStderr().write() replays rerendered frame', async (t: TestContext) => {
	const stdout = createStdout();
	const stderr = createStdout();
	const {unmount} = render(<DebugStderrWriteAfterRerenderApp />, {
		stdout,
		stderr,
		debug: true,
	});
	await waitForCondition(() =>
		getWriteCalls(stderr).some(write => write.includes('from stderr hook\n')),
	);
	await waitForCondition(() =>
		getWriteCalls(stdout)
			.slice(1)
			.some(write => write.includes('Updated')),
	);

	const stdoutWrites = getWriteCalls(stdout);
	const stderrWrites = getWriteCalls(stderr);
	const stdoutWritesAfterInitialRender = stdoutWrites.slice(1);

	t.assert.ok(stderrWrites.some(write => write.includes('from stderr hook\n')));
	t.assert.strictEqual(
		stderrWrites.some(write => write.includes('Updated')),
		false,
	);
	t.assert.strictEqual(
		stderrWrites.some(write => write.includes('Initial')),
		false,
	);
	t.assert.ok(
		stdoutWritesAfterInitialRender.some(write => write.includes('Updated')),
	);
	t.assert.strictEqual(
		stdoutWritesAfterInitialRender.some(write => write.includes('Initial')),
		false,
	);
	t.assert.strictEqual(
		stdoutWritesAfterInitialRender.some(write =>
			write.includes('from stderr hook\n'),
		),
		false,
	);
	t.assert.strictEqual(stdoutWrites.includes(''), false);
	t.assert.strictEqual(stderrWrites.includes(''), false);

	unmount();
});

// Fullscreen frames are the only ones Ink renders without a trailing newline,
// which is what makes the cursor suffix measure from the last visible line
// rather than from one row past it. These drive that through the real
// `render()` wiring — `outputToRender = isFullscreen ? output : output + '\n'`
// — instead of handing log-update a hand-built string.

const fullscreenLines = (count: number, marker: string): string[] =>
	Array.from({length: count}, (_, index) =>
		index === 1 ? `Line ${index}${marker}` : `Line ${index}`,
	);

function FullscreenCursorApp({
	lineCount,
	cursorY,
	marker,
}: {
	readonly lineCount: number;
	readonly cursorY: number;
	readonly marker: string;
}) {
	return (
		<Box flexDirection="column">
			{fullscreenLines(lineCount, marker).map((line, i) => (
				<Text key={line}>
					{line.slice(0, 3)}
					{i === cursorY && <Cursor />}
					{line.slice(3)}
				</Text>
			))}
		</Box>
	);
}

// Both renderers need covering here. The trailing newline is omitted for
// fullscreen in either mode, but only the incremental renderer skips the final
// cursorNextLine to keep the cursor on the last line, so it is the one where
// the row basis is easiest to get wrong.
const inkRenderingModes = [
	{name: 'standard rendering', incremental: false},
	{name: 'incremental rendering', incremental: true},
] as const;

for (const {name, incremental} of inkRenderingModes) {
	test(`${name} - fullscreen: cursor lands on the requested row across rerender and cursor-only update`, async (t: TestContext) => {
		const stdout = createStdout();
		// Output that exactly fills the viewport is fullscreen, so Ink omits
		// the trailing newline and the renderer stops on the last visible line.
		(stdout as any).rows = 5;

		const {rerender, unmount, waitUntilRenderFlush} = render(
			<FullscreenCursorApp lineCount={5} cursorY={2} marker="" />,
			{stdout, incrementalRendering: incremental, interactive: true},
		);
		await waitUntilRenderFlush();

		// 5 lines with no trailing newline: the cursor is left on row 4, so
		// reaching y=2 is cursorUp(2). Measuring from the visible-line count
		// instead would emit cursorUp(3) and land a row too high.
		const expected =
			ansiEscapes.cursorUp(2) + ansiEscapes.cursorTo(3) + showCursorEscape;
		const overshoot =
			ansiEscapes.cursorUp(3) + ansiEscapes.cursorTo(3) + showCursorEscape;

		const firstRender = getWriteCalls(stdout).join('');
		t.assert.ok(firstRender.includes(expected), 'first frame');
		t.assert.strictEqual(
			firstRender.includes(overshoot),
			false,
			'first frame does not overshoot',
		);

		const writesBeforeRerender = (stdout.write as any).callCount as number;
		rerender(<FullscreenCursorApp lineCount={5} cursorY={2} marker="!" />);
		await waitUntilRenderFlush();

		const changedRerender = getWriteCalls(stdout)
			.slice(writesBeforeRerender)
			.join('');
		// Incremental updates may write only the changed suffix. Assert the
		// resulting screen instead of requiring the whole line in one write.
		t.assert.deepStrictEqual(
			reconstructTerminalLines(
				getWriteCalls(stdout).join('').replaceAll('\n', '\r\n'),
				5,
			),
			fullscreenLines(5, '!'),
			'content actually changed',
		);
		t.assert.ok(changedRerender.includes(expected), 'changed rerender');
		t.assert.strictEqual(
			changedRerender.includes(overshoot),
			false,
			'changed rerender does not overshoot',
		);

		const writesBeforeCursorMove = (stdout.write as any).callCount as number;
		rerender(<FullscreenCursorApp lineCount={5} cursorY={0} marker="!" />);
		await waitUntilRenderFlush();

		// Output is unchanged, so this takes the cursor-only path, which derives
		// the bottom row from previousLineCount (5) rather than from the output.
		// Not on Windows: fullscreen frames there always take the clearing
		// path instead, so the expected sequence comes from sync(). It works
		// out to the same bytes, because both measure from lines.length - 1.
		const cursorOnly = getWriteCalls(stdout)
			.slice(writesBeforeCursorMove)
			.join('');
		t.assert.ok(
			cursorOnly.includes(
				ansiEscapes.cursorUp(4) + ansiEscapes.cursorTo(3) + showCursorEscape,
			),
			'cursor-only update',
		);
		t.assert.strictEqual(
			cursorOnly.includes(
				ansiEscapes.cursorUp(5) + ansiEscapes.cursorTo(3) + showCursorEscape,
			),
			false,
			'cursor-only update does not overshoot',
		);

		unmount();
	});
}

// Both renderers again: `sync()` is a separate implementation in each, so
// identical behaviour today is not a reason to leave one of them untested.
for (const {name, incremental} of inkRenderingModes) {
	test(`${name} - fullscreen: cursor lands on the requested row on the sync path`, async (t: TestContext) => {
		const stdout = createStdout();
		(stdout as any).rows = 5;

		let lastCursor: CursorPosition | undefined;
		const onCursorUpdated = (cursor: CursorPosition | undefined) => {
			lastCursor = cursor;
		};

		// Output taller than the viewport is still fullscreen, and the second
		// such frame clears the terminal and repositions through log.sync()
		// rather than through the renderer's normal write path.
		const {rerender, unmount, waitUntilRenderFlush} = render(
			<FullscreenCursorApp lineCount={6} cursorY={2} marker="" />,
			{
				stdout,
				incrementalRendering: incremental,
				onCursorUpdated,
				interactive: true,
			},
		);
		await waitUntilRenderFlush();

		const writesBeforeRerender = (stdout.write as any).callCount as number;
		rerender(<FullscreenCursorApp lineCount={6} cursorY={2} marker="!" />);
		await waitUntilRenderFlush();

		const synced = getWriteCalls(stdout).slice(writesBeforeRerender).join('');
		t.assert.ok(synced.includes(homeAndEraseDown), 'took the sync path');
		// 6 lines with no trailing newline: the cursor is left on row 5, so y=2
		// is cursorUp(3), not the cursorUp(4) a visible-line-count basis gives.
		t.assert.ok(
			synced.includes(
				ansiEscapes.cursorUp(3) + ansiEscapes.cursorTo(3) + showCursorEscape,
			),
		);
		t.assert.strictEqual(
			synced.includes(
				ansiEscapes.cursorUp(4) + ansiEscapes.cursorTo(3) + showCursorEscape,
			),
			false,
		);

		t.assert.deepStrictEqual(lastCursor, {x: 3, y: 2});

		unmount();
	});
}

for (const [i, config] of (
	[
		{text: '', cursorTo: 2, cursorUp: 1, cursor: {x: 2, y: 0}},
		{text: 'the quick', cursorTo: 5, cursorUp: 1, cursor: {x: 5, y: 2}},
		{text: '3456 7', cursorTo: 1, cursorUp: 1, cursor: {x: 1, y: 2}},
		{text: '3456 7', cursorTo: 1, cursorUp: 1, cursor: {x: 1, y: 2}},
	] as const
).entries()) {
	test(`cursor wraps after text #${i}`, async (t: TestContext) => {
		const stdout = createStdout(5);
		const stdin = createStdin();

		let lastCursor: CursorPosition | undefined;
		const onCursorUpdated = (cursor: CursorPosition | undefined) => {
			lastCursor = cursor;
		};

		const {unmount, waitUntilRenderFlush} = render(
			<InputApp initialText={config.text} />,
			{stdout, stdin, onCursorUpdated, interactive: true},
		);
		await waitUntilRenderFlush();

		const firstRenderOutput = getWriteCalls(stdout).join('');
		t.assert.ok(
			firstRenderOutput.includes(showCursorEscape),
			'cursor should be visible after first render',
		);
		t.assert.deepStrictEqual(
			lastCursor,
			config.cursor,
			`cursor should be at ${JSON.stringify(config.cursor)}`,
		);
		t.assert.ok(
			firstRenderOutput.includes(ansiEscapes.cursorTo(config.cursorTo)),
			`cursor should be at column ${config.cursorTo}; saw ${JSON.stringify(firstRenderOutput)}`,
		);
		// It renders with a trailing newline, so need to move up one row
		t.assert.ok(
			firstRenderOutput.includes(ansiEscapes.cursorUp(config.cursorUp)),
			`cursor should be on last visible line - ${config.cursorUp - 1}`,
		);

		unmount();
	});
}

for (const [i, config] of (
	[
		{text: '01 345', offset: 3, cursorTo: 0, cursorUp: 1, cursor: {x: 0, y: 1}},
		{text: '0\n23', offset: 3, cursorTo: 1, cursorUp: 1, cursor: {x: 1, y: 1}},
	] as const
).entries()) {
	test(`cursor wraps within text #${i}`, async (t: TestContext) => {
		await withInteractiveRender(
			<InputApp initialText={config.text} offset={config.offset} />,
			({stdout, getLastCursor}) => {
				const firstRenderOutput = getWriteCalls(stdout).join('');
				// Cursor should be shown at x=2 (after "> ")
				t.assert.ok(
					firstRenderOutput.includes(showCursorEscape),
					'cursor should be visible after first render',
				);
				t.assert.deepStrictEqual(
					getLastCursor(),
					config.cursor,
					`cursor should be at ${JSON.stringify(config.cursor)}`,
				);
				t.assert.ok(
					firstRenderOutput.includes(ansiEscapes.cursorTo(config.cursorTo)),
					`cursor should be at column ${config.cursorTo}; saw ${JSON.stringify(firstRenderOutput)}`,
				);
				// It renders with a trailing newline, so need to move up one row
				t.assert.ok(
					firstRenderOutput.includes(ansiEscapes.cursorUp(config.cursorUp)),
					`cursor should be on last visible line - ${config.cursorUp - 1}`,
				);
			},
		);
	});
}

test('overflowX - single text node inside overflow container with <Cursor />', (t: TestContext) => {
	const output = renderToString(
		<Box width={5} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>
					<Cursor />
					Hello World
				</Text>
			</Box>
		</Box>,
	);

	t.assert.strictEqual(stripAnsi(output), 'Hello');
});

for (const {wrap, expected, expectedCursor} of [
	{wrap: 'truncate-end', expected: 'Hell…', expectedCursor: {x: 0, y: 0}},
	{wrap: 'truncate-middle', expected: 'He…ld', expectedCursor: {x: 0, y: 0}},
	// The start is truncated away, taking the cursor with it
	{wrap: 'truncate-start', expected: '…orld', expectedCursor: undefined},
] as const) {
	const outcome = expectedCursor ? 'is kept' : 'is hidden';
	test(`wrap=${wrap} - single text node wrapping with <Cursor /> at start ${outcome}`, async (t: TestContext) => {
		await withInteractiveRender(
			<Box width={5}>
				<Text wrap={wrap}>
					<Cursor />
					Hello World
				</Text>
			</Box>,
			async ({getLastCursor, getLastTrimmedRender}) => {
				t.assert.strictEqual(getLastTrimmedRender(), expected);
				t.assert.deepStrictEqual(getLastCursor(), expectedCursor);
			},
		);
	});
}

for (const {wrap, expected} of [
	{wrap: 'truncate-end', expected: 'Hell…'},
	{wrap: 'truncate-middle', expected: 'He…ld'},
	{wrap: 'truncate-start', expected: '…orld'},
] as const) {
	test(`wrap=${wrap} - single text node wrapping with <Cursor /> at end`, async (t: TestContext) => {
		await withInteractiveRender(
			<Box width={5}>
				<Text wrap={wrap}>
					Hello World
					<Cursor />
				</Text>
			</Box>,
			async ({getLastCursor, getLastTrimmedRender}) => {
				t.assert.strictEqual(getLastTrimmedRender(), expected);
				t.assert.deepStrictEqual(getLastCursor(), {x: 5, y: 0});
			},
		);
	});
}

test('truncate-middle with truncated <Cursor /> hides the cursor', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={5}>
			<Text wrap="truncate-middle">
				Hello
				<Cursor />
				World
			</Text>
		</Box>,
		async ({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('wrap=truncate-middle - cursor in retained suffix', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={6}>
			<Text wrap="truncate-middle">
				abcdefg
				<Cursor />
				hi
			</Text>
		</Box>,
		async ({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'abc…hi');
			t.assert.deepStrictEqual(getLastCursor(), {x: 4, y: 0});
		},
	);
});

test('wrap=truncate-middle - cursor within retained suffix', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={6}>
			<Text wrap="truncate-middle">
				abcdefgh
				<Cursor />i
			</Text>
		</Box>,
		async ({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'abc…hi');
			t.assert.deepStrictEqual(getLastCursor(), {x: 5, y: 0});
		},
	);
});

test('wrap=truncate-middle - multiline with truncated <Cursor /> on second line is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={5}>
			<Text wrap="truncate-middle">
				first long line
				{'\n'}
				Hello
				<Cursor />
				World
			</Text>
		</Box>,
		async ({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'fi…ne\nHe…ld');
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('wrap=truncate-middle - multiline with <Cursor /> in retained suffix on second line', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={5}>
			<Text wrap="truncate-middle">
				first long line
				{'\n'}
				HelloWor
				<Cursor />
				ld
			</Text>
		</Box>,
		async ({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'fi…ne\nHe…ld');
			t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 1});
		},
	);
});

test('padding with <Cursor /> is counted once', async (t: TestContext) => {
	await withInteractiveRender(
		<Box padding={2}>
			<Text>
				<Cursor />X
			</Text>
		</Box>,
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 2});
		},
	);
});

test('<Cursor /> does not pollute screen readers', (t: TestContext) => {
	const stdout = createStdout(100);
	const {unmount} = render(
		<Box>
			<Text>
				Hello <Cursor />
				World
			</Text>
		</Box>,
		{
			stdout,
			debug: true,
			isScreenReaderEnabled: true,
		},
	);

	const output = stdout.get();

	t.assert.strictEqual(output, 'Hello World');

	unmount();
});

test('<Cursor /> handles wide characters', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				你好你
				<Cursor />
			</Text>
		</Box>,
		{stdoutColumns: 4},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 1});
		},
	);
});

test('<Cursor /> interleaves in wide and narrow characters', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				{'> '}你好
				<Cursor />你
			</Text>
		</Box>,
		{stdoutColumns: 4},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 1});
		},
	);
});

test('<Cursor /> handles ansi sanitization', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				A{'\u{1B}[2J'}
				B
				<Cursor />C
			</Text>
		</Box>,
		{stdoutColumns: 4},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
		},
	);
});

test('<Cursor /> handles styling', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				<Text color="red">ABCD</Text>
				<Cursor />E
			</Text>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 1});
		},
	);
});

test('<Cursor /> handles placement within styling', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				<Text color="red">
					A
					<Cursor />B
				</Text>
				C
			</Text>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getWriteCallsString}) => {
			t.assert.ok(getWriteCallsString().includes(ansiStyles.red.open));
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});
		},
	);
});

test('<Cursor /> handles style-adding transforms', async (t: TestContext) => {
	const stdout = createStdout(3);
	const stdin = createStdin();

	let lastCursor: CursorPosition | undefined;
	const onCursorUpdated = (cursor: CursorPosition | undefined) => {
		lastCursor = cursor;
	};

	const addStyle = (s: string) =>
		ansiStyles.red.open + s + ansiStyles.red.close;

	const {unmount, waitUntilRenderFlush} = render(
		<Box>
			<Text>
				<Transform transform={addStyle}>ABCD</Transform>
				<Cursor />E
			</Text>
		</Box>,
		{stdout, stdin, onCursorUpdated, interactive: true},
	);
	await waitUntilRenderFlush();

	t.assert.deepStrictEqual(lastCursor, {x: 1, y: 1});

	unmount();
});

test('<Cursor /> is hidden when clipped via overflow', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={3} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>
					ABCD
					<Cursor />E
				</Text>
			</Box>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getWriteCallsString}) => {
			t.assert.strictEqual(getLastCursor(), undefined);

			const firstRenderOutput = getWriteCallsString();
			t.assert.strictEqual(
				firstRenderOutput.includes(showCursorEscape),
				false,
				'cursor should NOT be visible after first render',
			);
		},
	);
});

test('<Cursor /> is shown when rendered by itself', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={3} overflowX="hidden">
			<Cursor />
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getWriteCallsString}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 0});

			const firstRenderOutput = getWriteCallsString();
			t.assert.ok(
				firstRenderOutput.includes(showCursorEscape),
				'cursor should be visible after first render',
			);
		},
	);
});

test('<Cursor /> within truncate', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text wrap="truncate-end">
				a
				<Cursor />b
			</Text>
		</Box>,
		({getLastCursor, getWriteCallsString}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});

			const firstRenderOutput = getWriteCallsString();
			t.assert.ok(
				firstRenderOutput.includes(showCursorEscape),
				'cursor should be visible after first render',
			);
		},
	);
});

test('Clipped cursors should be hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box flexDirection="row" height={1}>
			<Box width={2} overflow="hidden">
				<Text>
					ab
					<Cursor />c
				</Text>
			</Box>
			<Box>
				<Text>other</Text>
			</Box>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'abother');
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('Handle sanitized control characters', async (t: TestContext) => {
	await withInteractiveRender(
		<Box flexDirection="row" height={1}>
			<Text>
				A{'\u{7}'}
				<Cursor />
				BC
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'ABC');
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});
		},
	);
});

test('explicit newline is accounted for without wrapping', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				a{'\n'}
				b
				<Cursor />c
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'a\nbc');
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 1});
		},
	);
});

test('tab expansion moves cursor to visual column', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				A{'\t'}
				{'\t'}
				<Cursor />B
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			// Tabs expand to 8 spaces, so A + 15 spaces before cursor
			t.assert.strictEqual(getLastTrimmedRender(), 'A               B');
			t.assert.deepStrictEqual(getLastCursor(), {x: 16, y: 0});
		},
	);
});

test('CRLF is normalised and cursor position is correct', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				AB
				{'\r\n'}C{'\t'}
				<Cursor />D
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			// \r\n becomes \n, tab expands to 8 spaces
			t.assert.strictEqual(getLastTrimmedRender(), 'AB\nC       D');
			t.assert.deepStrictEqual(getLastCursor(), {x: 8, y: 1});
		},
	);
});

test('cursor survives zero-width joiner emoji', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				{'\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'}
				<Cursor />X
			</Text>
		</Box>,
		({getLastCursor}) => {
			// The family emoji is one grapheme cluster, so cursor is after it
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
		},
	);
});

test('cursor at start of wrapped line', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				12345
				<Cursor />
				6789
			</Text>
		</Box>,
		{stdoutColumns: 5},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), '12345\n6789');
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 1});
		},
	);
});

test('<Cursor /> before a styled sibling wraps like the text it follows', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				{'a '}
				<Cursor />
				<Text color="red">bc</Text>
				{' d'}
			</Text>
		</Box>,
		{stdoutColumns: 4},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'a bc\n d');
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
		},
	);
});

for (const {name, junk} of [
	{name: 'CSI', junk: '\u{1B}[2J'},
	{name: 'BEL', junk: '\u{7}'},
] as const) {
	test(`<Cursor /> in a nested <Text /> handles ${name} sanitization before it`, async (t: TestContext) => {
		await withInteractiveRender(
			<Box>
				<Text>
					<Text>
						A{junk}
						B
						<Cursor />C
					</Text>
				</Text>
			</Box>,
			{stdoutColumns: 100},
			({getLastCursor, getLastTrimmedRender}) => {
				t.assert.strictEqual(getLastTrimmedRender(), 'ABC');
				t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
			},
		);
	});
}

for (const {name, junk} of [
	{name: 'CSI', junk: '\u{1B}[2J'},
	{name: 'BEL', junk: '\u{7}'},
] as const) {
	test(`<Cursor /> at the end of a nested <Text /> handles ${name} sanitization before it`, async (t: TestContext) => {
		await withInteractiveRender(
			<Box>
				<Text>
					<Text>
						A{junk}
						B
						<Cursor />
					</Text>
					C
				</Text>
			</Box>,
			{stdoutColumns: 100},
			({getLastCursor, getLastTrimmedRender}) => {
				t.assert.strictEqual(getLastTrimmedRender(), 'ABC');
				t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
			},
		);
	});
}

test('<Cursor /> in a nested <Text /> handles tab expansion before it', async (t: TestContext) => {
	// Assumes tab expansion happens in sanitizeSquashedText: "A\t" -> column 8
	await withInteractiveRender(
		<Box>
			<Text>
				<Text>
					{'A\t'}
					<Cursor />B
				</Text>
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 8, y: 0});
		},
	);
});

test('<Cursor /> on the last visible cell of a clipped box stays visible', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={3} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>
					ab
					<Cursor />
					cdef
				</Text>
			</Box>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'abc');
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
		},
	);
});

test('<Cursor /> on a vertically clipped row is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box height={1} overflowY="hidden">
			<Box flexShrink={0}>
				<Text>
					{'a\nb'}
					<Cursor />c
				</Text>
			</Box>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'a');
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> inside a style-adding <Transform /> still wraps correctly', async (t: TestContext) => {
	const addStyle = (s: string) =>
		ansiStyles.red.open + s + ansiStyles.red.close;

	await withInteractiveRender(
		<Box>
			<Text>
				<Transform transform={addStyle}>
					ABCD
					<Cursor />E
				</Transform>
			</Text>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'ABC\nDE');
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 1});
		},
	);
});

test('<Cursor /> on a character clipped at the edge is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={3} overflowX="hidden">
			<Box width={16} flexShrink={0}>
				<Text>
					abc
					<Cursor />
					def
				</Text>
			</Box>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), 'abc');
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> does not poison useCursor', async (t: TestContext) => {
	const Hook = () => {
		const {setCursorPosition} = useCursor();
		setCursorPosition({x: 1, y: 0});
		return (
			<Box>
				<Text>abc</Text>
			</Box>
		);
	};

	const Component = () => (
		<Box>
			<Text>
				a<Cursor />
				bc
			</Text>
		</Box>
	);
	await withInteractiveRender(
		<Hook />,
		{stdoutColumns: 3},
		async ({getLastCursor, rerender}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});

			await rerender(<Component />);
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});
		},
	);
});

test('useCursor does not poison <Cursor />', async (t: TestContext) => {
	const Hook = () => {
		const {setCursorPosition} = useCursor();
		setCursorPosition({x: 1, y: 0});
		return (
			<Box>
				<Text>hook</Text>
			</Box>
		);
	};

	const Component = () => (
		<Box>
			<Text>
				ab
				<Cursor />c
			</Text>
		</Box>
	);
	await withInteractiveRender(
		<Component />,
		{stdoutColumns: 5},
		async ({getLastCursor, rerender}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});

			await rerender(<Hook />);
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});

			// And back again
			await rerender(<Component />);
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 0});
		},
	);
});

test('Mixing useCursor and <Cursor /> in one tree throws', async (t: TestContext) => {
	const Hook = ({x}: {readonly x: number}) => {
		const {setCursorPosition} = useCursor();
		setCursorPosition({x, y: 0});
		return <Text>hook</Text>;
	};

	const Mixed = ({x}: {readonly x: number}) => (
		<Box flexDirection="column">
			<Hook x={x} />
			<Text>
				ab
				<Cursor />c
			</Text>
		</Box>
	);

	// The conflict should be reported on the very first frame that mixes
	// them, rather than letting <Cursor /> silently win until the hook
	// component happens to re-render.
	await t.assert.rejects(
		async () =>
			withInteractiveRender(<Mixed x={1} />, {stdoutColumns: 5}, () => {
				// Nop
			}),
		/Mixing cursor modes/,
	);
});

test('An inactive useCursor does not conflict with <Cursor />', async (t: TestContext) => {
	// E.g. a third-party input built on useCursor that is not focused
	const InactiveHook = ({label}: {readonly label: string}) => {
		const {setCursorPosition} = useCursor();
		setCursorPosition(undefined);
		return <Text>{label}</Text>;
	};

	const Mixed = ({label}: {readonly label: string}) => (
		<Box flexDirection="column">
			<InactiveHook label={label} />
			<Text>
				ab
				<Cursor />c
			</Text>
		</Box>
	);

	await withInteractiveRender(
		<Mixed label="one" />,
		{stdoutColumns: 5},
		async ({getLastCursor, rerender}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 1});

			// Re-rendering the inactive hook must not disturb <Cursor />
			await rerender(<Mixed label="two" />);
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 1});
		},
	);
});

test('Omitting <Cursor /> hides terminal cursor', async (t: TestContext) => {
	const Component = ({shown}: {shown: boolean}) => (
		<Box>
			<Text>
				a{shown && <Cursor />}
				bc
			</Text>
		</Box>
	);
	await withInteractiveRender(
		<Component shown />,
		{stdoutColumns: 3},
		async ({getLastCursor, getWriteCallsString, rerender}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 1, y: 0});

			await rerender(<Component shown={false} />);
			t.assert.strictEqual(
				getWriteCallsString().includes(hideCursorEscape),
				true,
				'hideCursorEscape should have been sent',
			);
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> in hidden content should not show up', async (t: TestContext) => {
	await withInteractiveRender(
		<Box flexDirection="column">
			<Box height={0} overflow="hidden">
				<Text>
					A<Cursor />B
				</Text>
			</Box>
			<Text>next</Text>
		</Box>,
		{stdoutColumns: 3},
		async ({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);

	await withInteractiveRender(
		<Box flexDirection="column">
			<Box height={1} contentOffsetY={1} overflow="hidden">
				<Text>
					A<Cursor />B
				</Text>
			</Box>
			<Text>next</Text>
		</Box>,
		{stdoutColumns: 3},
		async ({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> past the end of a fixed-height frame is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box height={1}>
			<Text>
				{'one\ntwo\nthree'}
				<Cursor />x
			</Text>
		</Box>,
		{stdoutColumns: 10},
		({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> after a glyph wider than its box lands on the next row', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={1}>
			<Text>
				😀
				<Cursor />m
			</Text>
		</Box>,
		{stdoutColumns: 10},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 1});
		},
	);
});

function HookCursor({tick}: {readonly tick: number}) {
	const {setCursorPosition} = useCursor();
	setCursorPosition({x: 2, y: 0});
	return <Text>tick {tick}</Text>;
}

test('useCursor with a stable position reports onCursorUpdated once across rerenders', async (t: TestContext) => {
	const updates: Array<CursorPosition | undefined> = [];
	const {rerender, unmount, waitUntilRenderFlush} = render(
		<HookCursor tick={0} />,
		{
			stdout: createStdout(20),
			stdin: createStdin(),
			interactive: true,
			onCursorUpdated(cursor) {
				updates.push(cursor);
			},
		},
	);
	await waitUntilRenderFlush();

	for (let tick = 1; tick <= 5; tick++) {
		rerender(<HookCursor tick={tick} />);
		// eslint-disable-next-line no-await-in-loop
		await waitUntilRenderFlush();
	}

	t.assert.deepStrictEqual(updates, [{x: 2, y: 0}]);
	unmount();
});

test('<Cursor /> reports onCursorUpdated once across rerenders', async (t: TestContext) => {
	const updates: Array<CursorPosition | undefined> = [];
	const {rerender, unmount, waitUntilRenderFlush} = render(
		<Text>
			ab
			<Cursor />
		</Text>,
		{
			stdout: createStdout(20),
			stdin: createStdin(),
			interactive: true,
			onCursorUpdated(cursor) {
				updates.push(cursor);
			},
		},
	);
	await waitUntilRenderFlush();

	for (let tick = 1; tick <= 3; tick++) {
		rerender(
			<Text>
				ab
				<Cursor />
			</Text>,
		);
		// eslint-disable-next-line no-await-in-loop
		await waitUntilRenderFlush();
	}

	t.assert.deepStrictEqual(updates, [{x: 2, y: 0}]);
	unmount();
});
test('<Cursor /> inside a nested content-replacing <Transform /> tracks the transformed text', async (t: TestContext) => {
	const mask = (s: string) => s.replaceAll(/./g, '*');

	await withInteractiveRender(
		<Box width={6}>
			<Text>
				<Transform transform={mask}>
					<Text>
						my pass word
						<Cursor />x
					</Text>
				</Transform>
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), '******\n******\n*');
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 2});
		},
	);
});

test('<Cursor /> past the right edge of the frame is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box width={3}>
			<Box width={16} flexShrink={0}>
				<Text>
					abcd
					<Cursor />
				</Text>
			</Box>
		</Box>,
		{stdoutColumns: 3},
		({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> inside a nested space-preserving <Transform /> tracks the transformed text', async (t: TestContext) => {
	const mask = (s: string) => s.replaceAll(/[^ ]/g, '*');

	await withInteractiveRender(
		<Box width={6}>
			<Text>
				<Transform transform={mask}>
					<Text>
						my pass word
						<Cursor />x
					</Text>
				</Transform>
			</Text>
		</Box>,
		{stdoutColumns: 100},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), '**\n****\n*****');
			t.assert.deepStrictEqual(getLastCursor(), {x: 4, y: 2});
		},
	);
});

test('<Cursor /> inside a nested <Transform /> never exposes the cursor marker or partial text', async (t: TestContext) => {
	const calls: string[] = [];
	const parseAndColor = (line: string) => {
		calls.push(line);
		const plain = stripAnsi(line);
		JSON.parse(plain);
		return `\u{1B}[32m${plain}\u{1B}[39m`;
	};

	await withInteractiveRender(
		<Box>
			<Text>
				<Transform transform={parseAndColor}>
					<Text>
						[1,
						<Cursor />
						2]
					</Text>
				</Transform>
			</Text>
		</Box>,
		{stdoutColumns: 20},
		({getLastCursor, getLastTrimmedRender}) => {
			t.assert.strictEqual(getLastTrimmedRender(), '[1,2]');
			t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 0});
		},
	);

	t.assert.ok(calls.length > 0);
	for (const call of calls) {
		t.assert.ok(!call.includes('\u{1B}]8;'), JSON.stringify(call));
		JSON.parse(stripAnsi(call));
	}
});

test('<Cursor /> above the top of the frame is hidden', async (t: TestContext) => {
	await withInteractiveRender(
		<Box flexDirection="column">
			<Box marginTop={-1}>
				<Text>
					a
					<Cursor />
				</Text>
			</Box>
			<Text>b</Text>
		</Box>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.strictEqual(getLastCursor(), undefined);
		},
	);
});

test('<Cursor /> is not captured by an ink://cursor link in user text', async (t: TestContext) => {
	await withInteractiveRender(
		<Box>
			<Text>
				{'\u{1B}]8;;ink://cursor\u{7}link\u{1B}]8;;\u{7}'}
				ab
				<Cursor />c
			</Text>
		</Box>,
		{stdoutColumns: 10},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 6, y: 0});
		},
	);
});

for (const isIncrementalRendering of [false, true]) {
	test(`alternateScreen: unmount() from onCursorUpdated fires once and writes nothing after leaving (incrementalRendering: ${isIncrementalRendering})`, async (t: TestContext) => {
		const stdout = createStdout(20);
		let calls = 0;
		const instance = render(<Text>plain</Text>, {
			stdout,
			stdin: createStdin(),
			interactive: true,
			alternateScreen: true,
			incrementalRendering: isIncrementalRendering,
			onCursorUpdated() {
				calls++;
				instance.unmount();
			},
		});
		await instance.waitUntilRenderFlush();

		instance.rerender(
			<Text>
				plain
				<Cursor />
			</Text>,
		);
		await instance.waitUntilRenderFlush();

		t.assert.strictEqual(calls, 1);
		const writes = getWriteCalls(stdout);
		const leaveIndex = writes.lastIndexOf(ansiEscapes.exitAlternativeScreen);
		t.assert.ok(leaveIndex >= 0);
		t.assert.strictEqual(
			stripAnsi(writes.slice(leaveIndex + 1).join('')).includes('plain'),
			false,
		);
	});
}

test('onCursorUpdated fires after <Static> output is written, which is not dropped or duplicated when the callback unmounts', async (t: TestContext) => {
	const stdout = createStdout(20);
	let calls = 0;
	const tree = (items: string[], hasCursor: boolean) => (
		<>
			<Static items={items}>{item => <Text key={item}>{item}</Text>}</Static>
			<Text>
				live
				{hasCursor && <Cursor />}
			</Text>
		</>
	);

	const instance = render(tree([], false), {
		stdout,
		stdin: createStdin(),
		interactive: true,
		onCursorUpdated() {
			calls++;
			instance.unmount();
		},
	});
	await instance.waitUntilRenderFlush();

	instance.rerender(tree(['static-line'], true));
	await instance.waitUntilRenderFlush();

	t.assert.strictEqual(calls, 1);
	const output = stripAnsi(getWriteCalls(stdout).join(''));
	t.assert.strictEqual(output.split('static-line').length - 1, 1);
});

test('onCursorUpdated does not fire for a plain unmount, which still positions the cursor in the final frame', async (t: TestContext) => {
	const stdout = createStdout(20);
	const updates: Array<CursorPosition | undefined> = [];
	const instance = render(
		<Text>
			ab
			<Cursor />
		</Text>,
		{
			stdout,
			stdin: createStdin(),
			interactive: true,
			onCursorUpdated(cursor) {
				updates.push(cursor);
			},
		},
	);
	await instance.waitUntilRenderFlush();
	t.assert.deepStrictEqual(updates, [{x: 2, y: 0}]);

	instance.rerender(
		<Text>
			abc
			<Cursor />
		</Text>,
	);
	instance.unmount();

	t.assert.deepStrictEqual(updates, [{x: 2, y: 0}]);
	t.assert.ok(getWriteCalls(stdout).join('').includes(showCursorEscape));
});

test('onCursorUpdated reports a cursor moved by a render nested in onRender once, in order', async (t: TestContext) => {
	const stdout = createStdout(20);
	const updates: Array<CursorPosition | undefined> = [];
	let shouldRerender = false;
	const tree = (text: string) => (
		<Text>
			{text}
			<Cursor />
		</Text>
	);
	const instance = render(tree('abc'), {
		stdout,
		stdin: createStdin(),
		debug: true,
		onRender() {
			if (!shouldRerender) {
				return;
			}

			shouldRerender = false;
			instance.rerender(tree('abcd'));
		},
		onCursorUpdated(cursor) {
			updates.push(cursor);
		},
	});
	await instance.waitUntilRenderFlush();

	// The resize paints outside a commit, so the `rerender()` from `onRender` paints nested in it.
	shouldRerender = true;
	stdout.columns = 2;
	stdout.emit('resize');
	await instance.waitUntilRenderFlush();

	t.assert.deepStrictEqual(updates, [
		{x: 3, y: 0},
		{x: 2, y: 1},
	]);
	instance.unmount();
});

for (const columns of [5, 6]) {
	test(`wrap=truncate - cursor before a newline survives truncation of a later line at ${columns} columns`, async (t: TestContext) => {
		await withInteractiveRender(
			<Text wrap="truncate">
				abc
				<Cursor />
				{'\n123456'}
			</Text>,
			{stdoutColumns: columns},
			({getLastCursor}) => {
				t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 0});
			},
		);
	});
}

// A cursor at the end of its own truncated line lands after the ellipsis,
// the same as a cursor at the end of truncated single-line text.
for (const wrap of [
	'truncate-end',
	'truncate-middle',
	'truncate-start',
] as const) {
	test(`wrap=${wrap} - cursor at the end of its own truncated line before a newline`, async (t: TestContext) => {
		await withInteractiveRender(
			<Text wrap={wrap}>
				abcdefgh
				<Cursor />
				{'\n12'}
			</Text>,
			{stdoutColumns: 5},
			({getLastCursor}) => {
				t.assert.deepStrictEqual(getLastCursor(), {x: 5, y: 0});
			},
		);
	});
}

test('wrap=truncate - cursor on an empty line before a truncated line', async (t: TestContext) => {
	await withInteractiveRender(
		<Text wrap="truncate">
			{'abc\n'}
			<Cursor />
			{'\n123456'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 1});
		},
	);
});

test('wrap=truncate - cursor at index 0 before a newline', async (t: TestContext) => {
	await withInteractiveRender(
		<Text wrap="truncate">
			<Cursor />
			{'\n123456'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 0});
		},
	);
});

test('wrap=wrap - cursor before a newline after a wrapped line', async (t: TestContext) => {
	await withInteractiveRender(
		<Text>
			abcdefgh
			<Cursor />
			{'\n123456'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 1});
		},
	);
});

test('wrap=wrap - cursor before a newline on a line that fits', async (t: TestContext) => {
	await withInteractiveRender(
		<Text>
			abc
			<Cursor />
			{'\n1234567'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 0});
		},
	);
});

test('wrap=wrap - cursor on an empty line after a wrapped line', async (t: TestContext) => {
	await withInteractiveRender(
		<Text>
			{'abcdefgh\n'}
			<Cursor />
			{'\n1234567'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 0, y: 2});
		},
	);
});

for (const columns of [5, 6]) {
	test(`wrap=truncate - cursor before a CRLF survives truncation of a later line at ${columns} columns`, async (t: TestContext) => {
		await withInteractiveRender(
			<Text wrap="truncate">
				abc
				<Cursor />
				{'\r\n123456'}
			</Text>,
			{stdoutColumns: columns},
			({getLastCursor}) => {
				t.assert.deepStrictEqual(getLastCursor(), {x: 3, y: 0});
			},
		);
	});
}

test('wrap=wrap - cursor before a CRLF after a wrapped line', async (t: TestContext) => {
	await withInteractiveRender(
		<Text>
			abcdefg
			<Cursor />
			{'\r\n12'}
		</Text>,
		{stdoutColumns: 5},
		({getLastCursor}) => {
			t.assert.deepStrictEqual(getLastCursor(), {x: 2, y: 1});
		},
	);
});

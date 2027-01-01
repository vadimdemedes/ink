import process from 'node:process';
import {Buffer} from 'node:buffer';
import {Readable} from 'node:stream';
import test, {type TestContext} from 'node:test';
import FakeTimers from '@sinonjs/fake-timers';
import React from 'react';
import {render, useInput, type Key} from '../src/index.js';
import createStdout from './helpers/create-stdout.js';
import {createStdin, emitReadable} from './helpers/create-stdin.js';
import term from './helpers/term.js';
import {act} from './helpers/act.js';

test(
	'useInput - handle legacy Ctrl+Space',
	// eslint-disable-next-line node-test/no-skip-test -- ConPTY drops a NUL byte written to its input.
	{skip: process.platform === 'win32'},
	async (t: TestContext) => {
		const ps = term('use-input', ['ctrlSpace']);
		ps.write('\u{0}');
		await ps.waitForExit();
		t.assert.ok(ps.output.includes('exited'));
	},
);

test('useInput - handle Ctrl+punctuation shortcut', async (t: TestContext) => {
	const ps = term('use-input', ['ctrlPunctuation']);
	ps.write('\u{1F}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test(
	'useInput - discrete priority keeps states in sync with useTransition during rapid input',
	// eslint-disable-next-line node-test/no-skip-test -- ConPTY drops raw VT key sequences written to its input.
	{skip: process.platform === 'win32'},
	async (t: TestContext) => {
		const ps = term('use-input-discrete-priority');
		// Simulate rapid delete key repeat at ~30ms intervals.
		// State starts pre-populated with "abcde". Send 5 rapid deletes
		// to clear it, then wait for transitions to settle and check state.
		const delay = async (ms: number) =>
			new Promise(resolve => {
				setTimeout(resolve, ms);
			});
		const pressDeleteKey = () => {
			ps.write('\u{1B}[3~');
		};

		// Use escape sequence for delete key (raw \x7F gets processed by pty)
		for (const delayMilliseconds of [0, 30, 60, 90, 120]) {
			setTimeout(() => {
				pressDeleteKey();
			}, delayMilliseconds);
		}

		await delay(200);

		// Wait for all transitions to settle, then press Enter to report state
		await delay(2000);
		ps.write('\r');
		await ps.waitForExit();
		const finalMatch = /FINAL .+/.exec(ps.output);
		t.diagnostic(`Output: ${finalMatch?.[0] ?? ps.output.slice(-300)}`);
		t.assert.ok(ps.output.includes('FINAL query:"" deferred:""'));
	},
);

test('useInput - handle lowercase character', async (t: TestContext) => {
	const ps = term('use-input', ['lowercase']);
	ps.write('q');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle uppercase character', async (t: TestContext) => {
	const ps = term('use-input', ['uppercase']);
	ps.write('Q');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - \\r should not count as an uppercase character', async (t: TestContext) => {
	const ps = term('use-input', ['uppercase']);
	ps.write('\r');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handles two returns in one chunk', async (t: TestContext) => {
	const ps = term('use-input', ['batchedReturns']);
	ps.write('\r\r');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - pasted carriage return', async (t: TestContext) => {
	const ps = term('use-input', ['pastedCarriageReturn']);
	ps.write('\rtest');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - pasted tab', async (t: TestContext) => {
	const ps = term('use-input', ['pastedTab']);
	ps.write('\ttest');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - receives bracketed paste when no usePaste handler is active', async (t: TestContext) => {
	const ps = term('use-input', ['bracketedPaste']);
	ps.write('\u{1B}[200~hello\u{1B}[201~');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle escape', async (t: TestContext) => {
	const ps = term('use-input', ['escape']);
	ps.write('\u{1B}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - escape does not set meta', async (t: TestContext) => {
	const ps = term('use-input', ['escapeNoMeta']);
	ps.write('\u{1B}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle ctrl', async (t: TestContext) => {
	const ps = term('use-input', ['ctrl']);
	ps.write('\u{6}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle meta', async (t: TestContext) => {
	const ps = term('use-input', ['meta']);
	ps.write('\u{1B}m');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle ctrl + meta + letter', async (t: TestContext) => {
	const ps = term('use-input', ['ctrlMeta']);
	ps.write('\u{1B}\u{2}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle meta + backspace (0x7F)', async (t: TestContext) => {
	const ps = term('use-input', ['metaBackspace']);
	ps.write('\u{1B}\u{7F}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - flushes ESC[ prefix as literal input', async (t: TestContext) => {
	const ps = term('use-input', ['escapeBracketPrefix']);
	ps.write('\u{1B}[');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle meta + O with pending flush', async (t: TestContext) => {
	const ps = term('use-input', ['metaUpperO']);
	ps.write('\u{1B}O');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle tab', async (t: TestContext) => {
	const ps = term('use-input', ['tab']);
	ps.write('\t');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle meta + tab', async (t: TestContext) => {
	const ps = term('use-input', ['metaTab']);
	ps.write('\u{1B}\t');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle shift + tab', async (t: TestContext) => {
	const ps = term('use-input', ['shiftTab']);
	ps.write('\u{1B}[Z');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle backspace', async (t: TestContext) => {
	const ps = term('use-input', ['backspace']);
	ps.write('\u{8}');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - identifies Insert and preserves its modifiers', async (t: TestContext) => {
	const stdin = createStdin();
	const events: Array<{
		input: string;
		insert: boolean | undefined;
		shift: boolean;
		ctrl: boolean;
	}> = [];

	function Example() {
		useInput((input, {insert, shift, ctrl}) => {
			events.push({input, insert, shift, ctrl});
		});
		return null;
	}

	const {unmount} = await act(async () =>
		render(<Example />, {stdin, stdout: createStdout(), patchConsole: false}),
	);
	t.after(unmount);

	await act(async () => {
		emitReadable(stdin, '\u{1B}[2~');
		emitReadable(stdin, '\u{1B}[2;2~');
		emitReadable(stdin, '\u{1B}[2;5~');
		emitReadable(stdin, '\u{1B}[57425u'); // Kitty keypad Insert
		emitReadable(stdin, '\u{1B}[3~'); // Delete
		emitReadable(stdin, 'a');
	});

	t.assert.deepStrictEqual(events, [
		{input: '', insert: true, shift: false, ctrl: false},
		{input: '', insert: true, shift: true, ctrl: false},
		{input: '', insert: true, shift: false, ctrl: true},
		{input: '', insert: true, shift: false, ctrl: false},
		{input: '', insert: false, shift: false, ctrl: false},
		{input: 'a', insert: false, shift: false, ctrl: false},
	]);
});

test('useInput - handle delete', async (t: TestContext) => {
	const ps = term('use-input', ['delete']);
	ps.write('\u{1B}[3~');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle remove (delete)', async (t: TestContext) => {
	const ps = term('use-input', ['remove']);
	ps.write('\u{1B}[3~');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle option + return (macOS)', async (t: TestContext) => {
	const ps = term('use-input', ['returnMeta']);
	ps.write('\u{1B}\r');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - decodes xterm modifyOtherKeys across reads', async (t: TestContext) => {
	const stdin = createStdin();
	const events: Array<{input: string; key: Key}> = [];
	function Example() {
		useInput((input, key) => {
			events.push({input, key});
		});
		return null;
	}

	let instance!: ReturnType<typeof render>;
	await act(async () => {
		instance = render(<Example />, {
			stdin,
			stdout: createStdout(),
			patchConsole: false,
		});
	});
	t.after(() => {
		instance.unmount();
	});

	await act(async () => {
		emitReadable(stdin, '\u{1B}[27;2;1');
		emitReadable(stdin, '3~\u{1B}[27;3;9~\u{1B}[27;5;44~');
		emitReadable(stdin, '\u{1B}[27;3;65~q');
	});

	t.assert.strictEqual(events.length, 5);
	t.assert.partialDeepStrictEqual(events, [
		{input: '\r', key: {return: true, shift: true, eventType: undefined}},
		{input: '', key: {tab: true, meta: true}},
		{input: ',', key: {ctrl: true}},
		{input: 'A', key: {meta: true, shift: false}},
		{input: 'q', key: {ctrl: false, shift: false, meta: false}},
	]);
});

test('useInput - handle Ctrl+F1 without crashing', async (t: TestContext) => {
	const ps = term('use-input', ['ctrlF1']);
	ps.write('\u{1B}[1;5P');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - reports rxvt Ctrl+F1 as function key 1', async (t: TestContext) => {
	const ps = term('use-input', ['rxvtCtrlF1']);
	ps.write('\u{1B}[11^');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - reports rxvt Ctrl+F2 as function key 2', async (t: TestContext) => {
	const ps = term('use-input', ['rxvtCtrlF2']);
	ps.write('\u{1B}[12^');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - keeps text after rxvt Ctrl+F1 in bracketed paste fallback', async (t: TestContext) => {
	const ps = term('use-input', ['pastedRxvtCtrlF1']);
	ps.write('\u{1B}[200~\u{1B}[11^hello\u{1B}[201~');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

test('useInput - handle unmapped ctrl escape sequence without crashing', async (t: TestContext) => {
	const ps = term('use-input', ['unmappedCtrlSequence']);
	// ESC [ 1 ; 5 I is focus-in with a ctrl modifier, not in the keyName map.
	ps.write('\u{1B}[1;5Iq');
	await ps.waitForExit();
	t.assert.ok(ps.output.includes('exited'));
});

for (const [name, sequence] of [
	['focus in', '\u{1B}[I'],
	['focus out', '\u{1B}[O'],
	['cursor position report', '\u{1B}[24;80R'],
	['SGR mouse report', '\u{1B}[<0;10;20M'],
	['legacy mouse report', '\u{1B}[M !"'],
	['primary device attributes', '\u{1B}[?62;1;4c'],
	['stray bracketed paste end', '\u{1B}[201~'],
	['unmapped legacy CSI', '\u{1B}[[Z'],
	['unmapped modified SS3', '\u{1B}O1;5Z'],
] as const) {
	test(`useInput - drops unmapped control sequence: ${name}`, async (t: TestContext) => {
		const stdin = createStdin();
		const events: Array<{input: string; escape: boolean}> = [];
		function Example() {
			useInput((input, key) => {
				events.push({input, escape: key.escape});
			});
			return null;
		}

		let instance!: ReturnType<typeof render>;
		await act(async () => {
			instance = render(<Example />, {
				stdin,
				stdout: createStdout(),
				patchConsole: false,
			});
		});
		t.after(() => {
			instance.unmount();
		});
		await act(async () => {
			emitReadable(stdin, sequence);
		});
		await act(async () => {
			emitReadable(stdin, 'q');
		});

		t.assert.deepStrictEqual(events, [{input: 'q', escape: false}]);
	});
}

for (const [name, chunk, expectedEvents] of [
	[
		'returns',
		'\r\r',
		[
			{input: '\r', return: true, tab: false},
			{input: '\r', return: true, tab: false},
		],
	],
	[
		'tabs',
		'\t\t',
		[
			{input: '', return: false, tab: true},
			{input: '', return: false, tab: true},
		],
	],
	[
		'return and tab',
		'\r\t',
		[
			{input: '\r', return: true, tab: false},
			{input: '', return: false, tab: true},
		],
	],
	[
		'return and line feed',
		'\r\n',
		[
			{input: '\r', return: true, tab: false},
			{input: '\n', return: false, tab: false},
		],
	],
] as const) {
	test(`useInput - receives control characters read in one chunk as individual keys: ${name}`, async (t: TestContext) => {
		const stdin = createStdin();
		const events: Array<{input: string; return: boolean; tab: boolean}> = [];
		function Example() {
			useInput((input, key) => {
				events.push({input, return: key.return, tab: key.tab});
			});
			return null;
		}

		let instance!: ReturnType<typeof render>;
		await act(async () => {
			instance = render(<Example />, {
				stdin,
				stdout: createStdout(),
				patchConsole: false,
			});
		});
		t.after(() => {
			instance.unmount();
		});
		await act(async () => {
			emitReadable(stdin, chunk);
		});

		t.assert.deepStrictEqual(events, expectedEvents);
	});
}

test('useInput - meta + escape delivers empty input like plain escape', async (t: TestContext) => {
	const clock = FakeTimers.install({toFake: ['setTimeout', 'clearTimeout']});
	const stdin = createStdin();
	const events: Array<{input: string; escape: boolean; meta: boolean}> = [];
	function Example() {
		useInput((input, key) => {
			events.push({input, escape: key.escape, meta: key.meta});
		});
		return null;
	}

	let instance!: ReturnType<typeof render>;
	await act(async () => {
		instance = render(<Example />, {
			stdin,
			stdout: createStdout(),
			patchConsole: false,
		});
	});
	t.after(() => {
		instance.unmount();
		clock.uninstall();
	});
	for (const sequence of ['\u{1B}', '\u{1B}\u{1B}']) {
		// eslint-disable-next-line no-await-in-loop
		await act(async () => {
			emitReadable(stdin, sequence);
			// Fire the pending escape flush timer so it delivers the lone escape key.
			await clock.tickAsync(20);
		});
	}

	t.assert.deepStrictEqual(events, [
		{input: '', escape: true, meta: false},
		{input: '', escape: true, meta: true},
	]);
});

test('useInput - drops legacy mouse report read from a byte stream', async (t: TestContext) => {
	const stdin = Object.assign(new Readable({read() {}}), {
		// eslint-disable-next-line @typescript-eslint/naming-convention
		isTTY: true,
		setRawMode() {},
	});
	const inputs: string[] = [];
	function Example() {
		useInput(input => {
			inputs.push(input);
		});
		return null;
	}

	let instance!: ReturnType<typeof render>;
	await act(async () => {
		instance = render(<Example />, {
			stdin,
			stdout: createStdout(),
			patchConsole: false,
		});
	});
	t.after(() => {
		instance.unmount();
		stdin.destroy();
	});

	// Button press at column 1, row 2, decoded by Ink's own `setEncoding('utf8')`.
	for (const chunk of [
		Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x21, 0x22]),
		Buffer.from('q'),
	]) {
		// eslint-disable-next-line no-await-in-loop
		await act(async () => {
			stdin.push(chunk);
			await new Promise<void>(resolve => {
				setImmediate(resolve);
			});
		});
	}

	t.assert.deepStrictEqual(inputs, ['q']);
});

test('useInput - receives Ctrl+C after a bare legacy mouse prefix', async (t: TestContext) => {
	const stdin = Object.assign(new Readable({read() {}}), {
		// eslint-disable-next-line @typescript-eslint/naming-convention
		isTTY: true,
		setRawMode() {},
	});
	const keys: string[] = [];
	function Example() {
		useInput((input, key) => {
			keys.push(key.ctrl ? `Ctrl+${input}` : input);
		});
		return null;
	}

	let instance!: ReturnType<typeof render>;
	await act(async () => {
		instance = render(<Example />, {
			stdin,
			stdout: createStdout(),
			patchConsole: false,
			exitOnCtrlC: false,
		});
	});
	t.after(() => {
		instance.unmount();
		stdin.destroy();
	});

	// A control byte can't be a coordinate, so `ESC[M` ends there and Ctrl+C still arrives.
	for (const chunk of [Buffer.from([0x1b, 0x5b, 0x4d]), Buffer.from([0x03])]) {
		// eslint-disable-next-line no-await-in-loop
		await act(async () => {
			stdin.push(chunk);
			await new Promise<void>(resolve => {
				setImmediate(resolve);
			});
		});
	}

	t.assert.deepStrictEqual(keys, ['Ctrl+c']);
});

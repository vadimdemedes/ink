import process from 'node:process';
import os from 'node:os';
import * as path from 'node:path';
import url from 'node:url';
import {createRequire} from 'node:module';
import test, {type TestContext} from 'node:test';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {Text, render} from '../src/index.js';
import {run} from './helpers/run.js';
import createStdout from './helpers/create-stdout.js';

const require = createRequire(import.meta.url);

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
const {spawn} = require('node-pty') as typeof import('node-pty');

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));

test('exit normally without unmount() or exit()', async (t: TestContext) => {
	const output = await run('exit-normally');
	t.assert.ok(output.includes('exited'));
});

test('exit normally with two instances waiting for exit', async (t: TestContext) => {
	const output = await run('exit-normally-two-instances');
	// One `beforeExit` has to unmount both of them.
	t.assert.ok(output.includes('exited after 1 beforeExit'));
});

test('keep an instance that starts waiting for exit during beforeExit mounted until the next beforeExit', async (t: TestContext) => {
	const output = await run('exit-normally-render-on-before-exit');
	t.assert.ok(output.includes('late work done'));
	t.assert.ok(output.includes('exited'));
});

test('exit on unmount()', async (t: TestContext) => {
	const output = await run('exit-on-unmount');
	t.assert.ok(output.includes('exited'));
});

// eslint-disable-next-line node-test/require-assertion -- Passes when the process exits without an error.
test('exit when app finishes execution', async () => {
	await run('exit-on-finish');
});

test('exit on exit()', async (t: TestContext) => {
	const output = await run('exit-on-exit');
	t.assert.ok(output.includes('exited'));
});

test('exit on exit() with error', async (t: TestContext) => {
	const output = await run('exit-on-exit-with-error');
	t.assert.ok(output.includes('errored'));
});

test('exit on exit() with error with value property', async (t: TestContext) => {
	const output = await run('exit-on-exit-with-error-value-property');
	t.assert.ok(output.includes('errored'));
});

test('exit on exit() with result value', async (t: TestContext) => {
	const output = await run('exit-on-exit-with-result');
	t.assert.ok(output.includes('result:hello from ink'));
});

test('exit on exit() with object result', async (t: TestContext) => {
	const output = await run('exit-on-exit-with-value-object');
	t.assert.ok(output.includes('result:hello from ink object'));
});

test('exit on exit() with raw mode', async (t: TestContext) => {
	const output = await run('exit-raw-on-exit');
	t.assert.ok(output.includes('exited'));
});

test('exit on exit() with raw mode with error', async (t: TestContext) => {
	const output = await run('exit-raw-on-exit-with-error');
	t.assert.ok(output.includes('errored'));
});

test('exit on unmount() with raw mode', async (t: TestContext) => {
	const output = await run('exit-raw-on-unmount');
	t.assert.ok(output.includes('exited'));
});

test('exit with thrown error', async (t: TestContext) => {
	const output = await run('exit-with-thrown-error');
	t.assert.ok(output.includes('errored'));
});

test('don’t exit while raw mode is active', async (t: TestContext) => {
	let isExitedBeforeQuit = false;

	const exitOutput = await new Promise<string>((resolve, reject) => {
		const env: Record<string, string> = {
			...process.env,
			// eslint-disable-next-line @typescript-eslint/naming-convention
			NODE_NO_WARNINGS: '1',
		};

		const term = spawn(
			process.execPath,
			[
				'--import=tsx',
				path.join(__dirname, './fixtures/exit-double-raw-mode.tsx'),
			],
			{
				name: 'xterm-color',
				useConptyDll: true,
				cols: 100,
				cwd: __dirname,
				env,
			},
		);

		let output = '';

		term.onData(data => {
			if (data === 's') {
				setTimeout(() => {
					isExitedBeforeQuit = isExited;
					term.write('q');
				}, 500);

				setTimeout(() => {
					term.kill();
					reject(new Error('Test timed out - process did not exit in time'));
				}, 2000);
			} else {
				output += data;
			}
		});

		let isExited = false;

		term.onExit(({exitCode}) => {
			isExited = true;

			if (exitCode === 0) {
				resolve(output);
				return;
			}

			reject(new Error(`Process exited with code ${exitCode}`));
		});
	});

	t.assert.strictEqual(isExitedBeforeQuit, false);
	t.assert.ok(exitOutput.includes('exited'));
});

test('exit when DEV is set', async (t: TestContext) => {
	const output = await run('exit-normally', {
		env: {
			// eslint-disable-next-line @typescript-eslint/naming-convention
			DEV: 'true',
		},
	});
	// Warning output depends on whether a local React DevTools server is running.
	t.assert.ok(output.includes('exited'));
});

test('exit on exit() with error and static output', async (t: TestContext) => {
	const output = await run('exit-with-static');
	// Error is propagated, not swallowed
	t.assert.ok(output.includes('errored'));
	// Static items rendered
	t.assert.ok(output.includes('A'));
	t.assert.ok(output.includes('B'));
	t.assert.ok(output.includes('C'));
	// Static items NOT duplicated (the bug from #397)
	const cleaned = stripAnsi(output);
	t.assert.strictEqual(cleaned.split('A').length - 1, 1);
});

test('unmount on process.exit() after a dependency using signal-exit 4 registered an exit handler', async (t: TestContext) => {
	const output = await run('exit-after-signal-exit-v4-user');
	t.assert.ok(output.includes('Hello World'));
	t.assert.ok(output.includes('unmounted'), 'Ink did not unmount on exit');
});

test('unmount every instance on process.exit() after a dependency using signal-exit 4 registered an exit handler', async (t: TestContext) => {
	const output = await run('exit-two-instances-after-signal-exit-v4-user');
	t.assert.ok(output.includes('unmounted first'));
	t.assert.ok(output.includes('unmounted second'));
});

test('instances share one exit listener', (t: TestContext) => {
	const exitListenerCount = process.listenerCount('exit');
	const instances = Array.from({length: 11}, () =>
		render(<Text>Hello World</Text>, {
			stdout: createStdout(),
			patchConsole: false,
		}),
	);

	t.assert.strictEqual(process.listenerCount('exit'), exitListenerCount + 1);

	for (const instance of instances.slice(1)) {
		instance.unmount();
	}

	t.assert.strictEqual(process.listenerCount('exit'), exitListenerCount + 1);

	instances[0]!.unmount();
	t.assert.strictEqual(process.listenerCount('exit'), exitListenerCount);
});

test('instances waiting for exit share one beforeExit listener', async (t: TestContext) => {
	const beforeExitListenerCount = process.listenerCount('beforeExit');
	const instances = Array.from({length: 11}, () =>
		render(<Text>Hello World</Text>, {
			stdout: createStdout(),
			patchConsole: false,
		}),
	);

	t.assert.strictEqual(
		process.listenerCount('beforeExit'),
		beforeExitListenerCount,
	);

	for (const instance of instances) {
		void instance.waitUntilExit();
		void instance.waitUntilExit();
	}

	t.assert.strictEqual(
		process.listenerCount('beforeExit'),
		beforeExitListenerCount + 1,
	);

	for (const instance of instances.slice(1)) {
		instance.unmount();
	}

	await Promise.all(
		instances.slice(1).map(async instance => instance.waitUntilExit()),
	);
	t.assert.strictEqual(
		process.listenerCount('beforeExit'),
		beforeExitListenerCount + 1,
	);

	instances[0]!.unmount();
	t.assert.strictEqual(
		process.listenerCount('beforeExit'),
		beforeExitListenerCount,
	);
});

const barCursorShape = '\u{1B}[6 q';
const resetCursorShape = '\u{1B}[0 q';

test(
	'restore the cursor shape on SIGINT',
	// eslint-disable-next-line node-test/no-skip-test -- Windows terminates the process without delivering the signal.
	{skip: process.platform === 'win32'},
	async (t: TestContext) => {
		const term = spawn(
			process.execPath,
			[
				'--import=tsx',
				path.join(__dirname, './fixtures/cursor-shape-sigint.tsx'),
			],
			{
				name: 'xterm-color',
				cols: 100,
				cwd: __dirname,
				env: {
					...process.env,
					// eslint-disable-next-line @typescript-eslint/naming-convention
					CI: 'false',
					// eslint-disable-next-line @typescript-eslint/naming-convention
					NODE_NO_WARNINGS: '1',
				},
			},
		);

		let output = '';
		let isSignalSent = false;

		term.onData(data => {
			output += data;

			// The frame is written after the cursor shape.
			if (isSignalSent || !output.includes('Hello World')) {
				return;
			}

			isSignalSent = true;
			term.kill('SIGINT');
		});

		const exit = await new Promise<{exitCode: number; signal?: number}>(
			resolve => {
				term.onExit(resolve);
			},
		);

		const barIndex = output.indexOf(barCursorShape);
		t.assert.notStrictEqual(barIndex, -1);
		t.assert.ok(output.slice(barIndex).includes(resetCursorShape));
		t.assert.strictEqual(exit.signal, os.constants.signals.SIGINT);
	},
);

test('restore the cursor shape when the React tree throws', async (t: TestContext) => {
	const output = await run('cursor-shape-throw');
	const barIndex = output.indexOf(barCursorShape);
	t.assert.notStrictEqual(barIndex, -1);
	t.assert.ok(output.slice(barIndex).includes(resetCursorShape));
	t.assert.ok(output.includes('errored'));
});

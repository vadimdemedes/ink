import {useEffect, useEffectEvent} from 'react';
import parseKeypress, {nonAlphanumericKeys} from '../parse-keypress.js';
import reconciler from '../reconciler.js';
import {useStdinContext} from './use-stdin.js';

/**
Handy information about a key that was pressed.
*/
export type Key = {
	/**
	Up arrow key was pressed.
	*/
	upArrow: boolean;

	/**
	Down arrow key was pressed.
	*/
	downArrow: boolean;

	/**
	Left arrow key was pressed.
	*/
	leftArrow: boolean;

	/**
	Right arrow key was pressed.
	*/
	rightArrow: boolean;

	/**
	Page Down key was pressed.
	*/
	pageDown: boolean;

	/**
	Page Up key was pressed.
	*/
	pageUp: boolean;

	/**
	Home key was pressed.
	*/
	home: boolean;

	/**
	End key was pressed.
	*/
	end: boolean;

	/**
	Return (Enter) key was pressed.
	*/
	return: boolean;

	/**
	Escape key was pressed.
	*/
	escape: boolean;

	/**
	Ctrl key was pressed.
	*/
	ctrl: boolean;

	/**
	Shift key was pressed.
	*/
	shift: boolean;

	/**
	Tab key was pressed.
	*/
	tab: boolean;

	/**
	Backspace key was pressed.
	*/
	backspace: boolean;

	/**
	Insert key was pressed. Always set by `useInput`, but optional for compatibility with existing `Key` objects.
	*/
	insert?: boolean;

	/**
	Delete key was pressed.
	*/
	delete: boolean;

	/**
	Number of the function key that was pressed, such as `1` for F1. `undefined` for other keys.
	*/
	functionKey?: number;

	/**
	[Meta key](https://en.wikipedia.org/wiki/Meta_key) was pressed.
	*/
	meta: boolean;

	/**
	Super key (Cmd on Mac, Win on Windows) was pressed.

	Only available with kitty keyboard protocol.
	*/
	super: boolean;

	/**
	Hyper key was pressed.

	Only available with kitty keyboard protocol.
	*/
	hyper: boolean;

	/**
	Caps Lock is active.

	Only available with kitty keyboard protocol.
	*/
	capsLock: boolean;

	/**
	Num Lock is active.

	Only available with kitty keyboard protocol.
	*/
	numLock: boolean;

	/**
	Event type for key events.

	Only available with kitty keyboard protocol.
	*/
	eventType?: 'press' | 'repeat' | 'release';
};

type Handler = (input: string, key: Key) => void;

type Options = {
	/**
	Enable or disable capturing of user input. Useful when there are multiple `useInput` hooks used at once to avoid handling the same input several times.

	@default true
	*/
	isActive?: boolean;
};

/**
A React hook that returns `void` and handles user input.
It's a more convenient alternative to using `StdinContext` and listening for `data` events. The callback you pass to `useInput` is called for each character when the user enters any input. However, if the user pastes text and it's more than one character, the callback will be called only once, and the whole string will be passed as `input`. A paste that contains only control characters, such as line breaks or tabs, can't be told apart from key presses, so the callback is called once for each character.

```
import {useInput} from 'ink';

const UserInput = () => {
  useInput((input, key) => {
    if (input === 'q') {
      // Exit program
    }

    if (key.leftArrow) {
      // Left arrow key pressed
    }
  });

  return …
};
```
*/
const useInput = (inputHandler: Handler, options: Options = {}) => {
	// eslint-disable-next-line @typescript-eslint/naming-convention
	const {setRawMode, internal_exitOnCtrlC, internal_eventEmitter} =
		useStdinContext();

	useEffect(() => {
		if (options.isActive === false) {
			return;
		}

		setRawMode(true);

		return () => {
			setRawMode(false);
		};
	}, [options.isActive, setRawMode]);

	const handleData = useEffectEvent((data: string) => {
		const keypress = parseKeypress(data);

		const key: Key = {
			upArrow: keypress.name === 'up',
			downArrow: keypress.name === 'down',
			leftArrow: keypress.name === 'left',
			rightArrow: keypress.name === 'right',
			pageDown: keypress.name === 'pagedown',
			pageUp: keypress.name === 'pageup',
			home: keypress.name === 'home',
			end: keypress.name === 'end',
			return: keypress.name === 'return',
			escape: keypress.name === 'escape',
			ctrl: keypress.ctrl,
			shift: keypress.shift,
			tab: keypress.name === 'tab',
			backspace: keypress.name === 'backspace',
			insert: keypress.name === 'insert',
			delete: keypress.name === 'delete',
			functionKey: /^f\d+$/.test(keypress.name)
				? Number(keypress.name.slice(1))
				: undefined,
			meta: keypress.meta,
			// Kitty keyboard protocol modifiers
			super: keypress.super ?? false,
			hyper: keypress.hyper ?? false,
			capsLock: keypress.capsLock ?? false,
			numLock: keypress.numLock ?? false,
			eventType: keypress.eventType,
		};

		let input: string;
		if (keypress.isKittyProtocol) {
			// Use text-as-codepoints field for printable keys (needed when
			// reportAllKeysAsEscapeCodes flag is enabled), suppress non-printable
			// Functional and modifier keys do not produce text input.
			input = keypress.isPrintable ? (keypress.text ?? keypress.name) : '';
		} else if (keypress.text !== undefined) {
			input = keypress.text;
		} else if (keypress.ctrl) {
			// Keypress.name is guaranteed non-undefined by parseKeypress,
			// but guard defensively since a TypeError here would crash the
			// entire Ink app (see https://github.com/vadimdemedes/ink/issues/901).
			input = keypress.name === 'space' ? ' ' : (keypress.name ?? '');
		} else {
			input = keypress.sequence;
		}

		if (
			!keypress.isKittyProtocol &&
			nonAlphanumericKeys.includes(keypress.name)
		) {
			input = '';

			const rxvtCtrlFunctionKey = /^.\[\d+\^/su.exec(keypress.sequence);
			if (rxvtCtrlFunctionKey && key.functionKey !== undefined) {
				input = keypress.sequence.slice(rxvtCtrlFunctionKey[0].length);
			}
		}

		// Strip escape prefix from broken/incomplete sequences that
		// parseKeypress did not fully resolve (e.g. a flushed "\u001B[").
		if (input.startsWith('\u{1B}')) {
			input = input.slice(1);
		}

		// Only plain text lacks an explicit Shift modifier.
		if (
			!keypress.isKittyProtocol &&
			keypress.text === undefined &&
			input.length === 1 &&
			/[A-Z]/.test(input)
		) {
			key.shift = true;
		}

		// If app is supposed to exit on Ctrl+C, skip input listeners.
		if (
			internal_exitOnCtrlC &&
			keypress.name === 'c' &&
			key.ctrl &&
			keypress.eventType !== 'release'
		) {
			return;
		}

		// Use discreteUpdates to assign DiscreteEventPriority to state
		// updates from keyboard input, ensuring they are processed at the
		// highest priority in concurrent mode.
		// @ts-expect-error Types require 5 arguments (fn, a, b, c, d) but only fn is needed at runtime.
		reconciler.discreteUpdates(() => {
			inputHandler(input, key);
		});
	});

	useEffect(() => {
		if (options.isActive === false) {
			return;
		}

		internal_eventEmitter.on('input', handleData);

		return () => {
			internal_eventEmitter.removeListener('input', handleData);
		};
	}, [options.isActive, internal_eventEmitter]);
};

export default useInput;

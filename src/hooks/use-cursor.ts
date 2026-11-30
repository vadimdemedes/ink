import {use, useRef, useCallback, useInsertionEffect} from 'react';
import CursorContext from '../components/CursorContext.js';
import {type CursorPosition, type CursorShape} from '../log-update.js';

type Options = {
	/**
	Cursor position relative to the Ink output. The cursor is shown at this position after every render. Omit it to hide the cursor, unless a position was set with `setCursorPosition()`.
	*/
	readonly position?: CursorPosition;

	/**
	Cursor shape. Pass `'default'` to switch to the terminal's own shape. Omit it to keep the terminal's own shape. When the component unmounts or stops passing `shape`, the terminal's own shape is restored.

	Terminals that don't support changing the cursor shape ignore it.
	*/
	readonly shape?: CursorShape;
};

/**
A React hook that controls the terminal cursor after each render.

This is essential for IME (Input Method Editor) support, where the composing character is displayed at the cursor location, and useful for modal input, like a vim-style editor that switches between a block and a bar cursor.

Pass the cursor state on every render. When the component unmounts, the cursor is hidden and the terminal's own cursor shape is restored.

`useCursor()` also returns `setCursorPosition()`, which sets the cursor position during render instead of passing it as an option. Pass `undefined` to hide the cursor.
*/
const useCursor = (options?: Options) => {
	const context = use(CursorContext);
	const positionRef = useRef<CursorPosition | undefined>(undefined);

	const setCursorPosition = useCallback(
		(position: CursorPosition | undefined) => {
			positionRef.current = position;
		},
		[],
	);

	// Propagate cursor state to log-update only during commit phase.
	// useInsertionEffect runs before resetAfterCommit (which triggers onRender),
	// and does NOT run for abandoned concurrent renders (e.g. suspended components).
	// This prevents cursor state from leaking across render boundaries.
	useInsertionEffect(() => {
		context.setCursorPosition(options?.position ?? positionRef.current);
		context.setCursorShape(options?.shape);
		return () => {
			context.setCursorPosition(undefined);
			context.setCursorShape(undefined);
		};
	});

	return {setCursorPosition};
};

export default useCursor;

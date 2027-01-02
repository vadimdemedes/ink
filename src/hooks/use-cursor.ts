import {use, useRef, useCallback, useLayoutEffect} from 'react';
import CursorContext from '../components/CursorContext.js';
import {type CursorPosition, type CursorShape} from '../log-update.js';

type Options = {
	/**
	Cursor position relative to the Ink output. The cursor is shown at this position after every render. Omit it to stop setting a position, unless one was set with `setCursorPosition()`. If several components set a position, the last one to set it wins, and the cursor is hidden when that component unmounts or stops setting one.
	*/
	readonly position?: CursorPosition;

	/**
	Cursor shape. Pass `'default'` to switch to the terminal's own shape. Omit it to leave the shape as it is. If several components pass `shape`, the last one to set it wins. When that component unmounts or stops passing `shape`, or the app exits, the terminal's own shape is restored.

	Terminals that don't support changing the cursor shape ignore it. Restoring the terminal's own shape, with `'default'` or on cleanup, is best effort: Ink sends `CSI 0 SP q`, which many terminals treat as their configured shape, but XTerm treats as a blinking block.
	*/
	readonly shape?: CursorShape;
};

/**
A React hook that controls the terminal cursor after each render.

This is essential for IME (Input Method Editor) support, where the composing character is displayed at the cursor location, and useful for modal input, like a vim-style editor that switches between a block and a bar cursor.

Pass the cursor state on every render. When the component that set the position unmounts or is hidden by `<Suspense>` or `<Activity>`, the cursor is hidden. When that happens to the component that set the shape, the terminal's own shape is restored.

`useCursor()` also returns `setCursorPosition()`, which sets the cursor position during render instead of passing it as an option. Pass `undefined` to stop setting a position, which hides the cursor unless another component has set it.
*/
const useCursor = (options?: Options) => {
	const context = use(CursorContext);
	const positionRef = useRef<CursorPosition | undefined>(undefined);
	// Identifies this hook as the owner of the cursor position and shape it requests.
	const owner = useRef({}).current;

	const setCursorPosition = useCallback(
		(position: CursorPosition | undefined) => {
			positionRef.current = position;
		},
		[],
	);

	// Propagate cursor state to log-update only during the commit phase.
	// Ink paints after layout effects, so the state is part of the same frame.
	// Layout effects don't run for abandoned concurrent renders, and React cleans them up when Suspense or Activity hides the component, so a hidden component doesn't keep the cursor.
	useLayoutEffect(() => {
		context.setCursorPosition(options?.position ?? positionRef.current, owner);
		const shape = options?.shape;
		if (shape !== undefined) {
			context.setCursorShape(shape, owner);
		}

		return () => {
			context.setCursorPosition(undefined, owner);
			if (shape !== undefined) {
				context.setCursorShape(undefined, owner);
			}
		};
	});

	return {setCursorPosition};
};

export default useCursor;

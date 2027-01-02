import ansiEscapes from 'ansi-escapes';

export type CursorPosition = {
	x: number;
	y: number;
};

// Cursor positions are terminal cell coordinates, so they have to be whole
// numbers. Fractions and non-finite values would otherwise end up in the
// escape sequences themselves (`CSI 1.5 A`, `CSI NaN G`), which terminals
// do not parse as cursor movements.
const normalizeCursorCoordinate = (value: number): number =>
	Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

export const normalizeCursorPosition = (
	position: CursorPosition | undefined,
): CursorPosition | undefined =>
	position === undefined
		? undefined
		: {
				x: normalizeCursorCoordinate(position.x),
				y: normalizeCursorCoordinate(position.y),
			};

const showCursorEscape = '\u{1B}[?25h';
const hideCursorEscape = '\u{1B}[?25l';

export {showCursorEscape, hideCursorEscape};

export type CursorShape =
	| 'default'
	| 'block'
	| 'bar'
	| 'underline'
	| 'blinking-block'
	| 'blinking-bar'
	| 'blinking-underline';

const cursorShapeCodes: Record<CursorShape, number> = {
	default: 0,
	'blinking-block': 1,
	block: 2,
	'blinking-underline': 3,
	underline: 4,
	'blinking-bar': 5,
	bar: 6,
};

// DECSCUSR (`CSI Ps SP q`). `undefined` means no component owns the shape, which restores the terminal's own shape.
const buildCursorShapeEscape = (shape: CursorShape | undefined): string =>
	`\u{1B}[${cursorShapeCodes[shape ?? 'default']} q`;

export type CursorShapeState = {
	set: (shape: CursorShape | undefined) => void;
	isPending: () => boolean;
	// Returns the bytes that apply the requested shape, or an empty string when the terminal already has it.
	take: () => string;
	// Returns the bytes that restore the terminal's own shape, or an empty string when Ink never changed it. The requested shape is kept, so the next render applies it again (for example after a suspended terminal is resumed).
	restore: () => string;
};

// Tracks the shape `useCursor` requests separately from the shape last written to the terminal. Erasing the frame doesn't change the terminal's cursor shape, so this state survives `clear()` and `reset()`.
export const createCursorShapeState = (): CursorShapeState => {
	let requestedShape: CursorShape | undefined;
	let writtenShape: CursorShape | undefined;

	return {
		set(shape) {
			requestedShape = shape;
		},
		isPending: () => requestedShape !== writtenShape,
		take() {
			if (requestedShape === writtenShape) {
				return '';
			}

			writtenShape = requestedShape;
			return buildCursorShapeEscape(requestedShape);
		},
		restore() {
			if (writtenShape === undefined) {
				return '';
			}

			writtenShape = undefined;
			return buildCursorShapeEscape(undefined);
		},
	};
};

/**
Compare two cursor positions. Returns true if they differ.
*/
// eslint-disable-next-line unicorn/consistent-boolean-name -- Exported helper that tests import by this name.
export const cursorPositionChanged = (
	a: CursorPosition | undefined,
	b: CursorPosition | undefined,
): boolean => a?.x !== b?.x || a?.y !== b?.y;

/**
Build escape sequence to move cursor from the bottom of the output to the target position and show it.

`bottomLine` is the row the renderer left the cursor on, counted from the top of the output.
That is always `lines.length - 1` for `lines = str.split('\n')`, whether or not the output ends
with a newline:

- With a trailing newline, `split` yields one extra empty element and the renderer stops just
  past the last visible line — which is `lines.length - 1`.
- Without one, there is no extra element and the renderer deliberately stops on the last visible
  line instead of moving past it — which is also `lines.length - 1`.

This is the same row basis `buildReturnToBottom` measures from, so the two stay in step.

`viewportRows` caps the move at the top row of the viewport. Rows above it have scrolled into scrollback, and a larger cursor-up makes some terminals jump there.
*/
export const buildCursorSuffix = (
	bottomLine: number,
	cursorPosition: CursorPosition | undefined,
	viewportRows = Infinity,
): string => {
	if (!cursorPosition) {
		return '';
	}

	const moveUp = Math.min(bottomLine - cursorPosition.y, viewportRows - 1);
	return (
		(moveUp > 0 ? ansiEscapes.cursorUp(moveUp) : '') +
		ansiEscapes.cursorTo(cursorPosition.x) +
		showCursorEscape
	);
};

/**
The viewport row, counted from the top, that `buildCursorSuffix` leaves the cursor on when the frame's bottom row is the last row of the viewport, as it is once a frame fills or overflows the viewport.

A frame that fits the viewport gives a row of at least `cursorPosition.y`, so taking the smaller of the two only changes moves in frames whose top has scrolled away.
*/
const getCursorViewportRow = (
	bottomLine: number,
	cursorPosition: CursorPosition,
	viewportRows: number,
): number =>
	viewportRows -
	1 -
	Math.min(Math.max(bottomLine - cursorPosition.y, 0), viewportRows - 1);

/**
Build escape sequence to move cursor from previousCursorPosition back to the bottom of output.
This must be done before eraseLines or any operation that assumes cursor is at the bottom.
*/
export const buildReturnToBottom = (
	previousLineCount: number,
	previousCursorPosition: CursorPosition | undefined,
): string => {
	if (!previousCursorPosition) {
		return '';
	}

	// PreviousLineCount is the raw `split('\n')` length, so `previousLineCount - 1`
	// is the row the cursor was left on regardless of a trailing newline — the same
	// basis `buildCursorSuffix` takes as its `bottomLine`.
	const down = previousLineCount - 1 - previousCursorPosition.y;
	return (
		(down > 0 ? ansiEscapes.cursorDown(down) : '') + ansiEscapes.cursorTo(0)
	);
};

export type CursorOnlyInput = {
	cursorWasShown: boolean;
	previousLineCount: number;
	previousCursorPosition: CursorPosition | undefined;
	cursorPosition: CursorPosition | undefined;
	viewportRows?: number;
};

/**
Build the escape sequence for cursor-only updates (output unchanged, cursor moved).
Hides cursor if it was previously shown, returns to bottom, then repositions.

`buildReturnToBottom` has just placed the cursor on row `previousLineCount - 1`, so the
suffix measures from there rather than recomputing the row from the output.
*/
export const buildCursorOnlySequence = (input: CursorOnlyInput): string => {
	const hidePrefix = input.cursorWasShown ? hideCursorEscape : '';
	const returnToBottom = buildReturnToBottom(
		input.previousLineCount,
		input.previousCursorPosition,
	);
	const cursorSuffix = buildCursorSuffix(
		input.previousLineCount - 1,
		input.cursorPosition,
		input.viewportRows,
	);
	return hidePrefix + returnToBottom + cursorSuffix;
};

/**
Build the prefix that hides cursor and returns to bottom before erasing or rewriting.
Returns empty string if cursor was not shown.
*/
export const buildReturnToBottomPrefix = (
	wasCursorShown: boolean,
	previousLineCount: number,
	previousCursorPosition: CursorPosition | undefined,
): string => {
	if (!wasCursorShown) {
		return '';
	}

	return (
		hideCursorEscape +
		buildReturnToBottom(previousLineCount, previousCursorPosition)
	);
};

/**
Build the sequence that walks up from the cursor to the frame's top row and erases from there down.

The move stops at the top row of the viewport, since the rows above it are in scrollback. The cursor's row is found in the larger of `previousViewportRows`, the height the frame was drawn in, and `viewportRows`. A terminal shrinking its rows drops the rows below the cursor before scrolling anything, so the cursor keeps that row unless the row is gone too, and then it is on the last row of `viewportRows`. A terminal that grows can bring rows back from scrollback and move the cursor down, which the larger height accounts for.

A terminal that shrinks and grows back between two writes, to the same or a smaller height, brings back rows from scrollback that nothing written shows. The cursor is then lower than its row here, so the move stops short and a few rows of the old frame are left behind instead of erasing the lines above it.
*/
export const buildEraseFromCursor = (
	bottomLine: number,
	cursorPosition: CursorPosition,
	previousViewportRows: number,
	viewportRows: number,
): string => {
	// `buildCursorSuffix` never moves below the bottom row, so a cursor set past the output sits on that row.
	const rowsBelowTop = Math.min(cursorPosition.y, bottomLine);
	const cursorRow = Math.min(
		getCursorViewportRow(
			bottomLine,
			cursorPosition,
			Math.max(previousViewportRows, viewportRows),
		),
		viewportRows - 1,
	);
	return (
		ansiEscapes.cursorMove(0, -Math.min(rowsBelowTop, cursorRow)) +
		ansiEscapes.cursorTo(0) +
		ansiEscapes.eraseDown
	);
};

/**
Build the sequence that erases the previous frame, as `clear` does before other output is written.

With a cursor shown, the frame's top row is found relative to the cursor instead of returning to the bottom first. A terminal shrinking its rows drops the rows below the cursor before scrolling anything, so the frame's bottom rows may be gone: moving down clamps at the last row and erasing upward from there reaches into the content above the frame.

`previousViewportRows` is the height the frame was drawn in and `viewportRows` the current one, as in `buildEraseFromCursor`.
*/
export const buildEraseFrame = (
	previousLineCount: number,
	previousCursorPosition: CursorPosition | undefined,
	previousViewportRows = Infinity,
	viewportRows = previousViewportRows,
): string => {
	if (!previousCursorPosition) {
		return ansiEscapes.eraseLines(Math.min(previousLineCount, viewportRows));
	}

	return (
		hideCursorEscape +
		buildEraseFromCursor(
			previousLineCount - 1,
			previousCursorPosition,
			previousViewportRows,
			viewportRows,
		)
	);
};

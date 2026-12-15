import {randomBytes} from 'node:crypto';
import ansiEscapes from 'ansi-escapes';
import stringWidth from 'string-width';
import {iterateAnsiGraphemes} from './string-utils.js';
import {type AnsiToken} from './ansi-tokenizer.js';

export type CursorPosition = {
	x: number;
	y: number;
};

const showCursorEscape = '\u{1B}[?25h';
const hideCursorEscape = '\u{1B}[?25l';

export {showCursorEscape, hideCursorEscape};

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

// The OSC 8 hyperlink used to mark the grapheme under an inline <Cursor />.
// This is built by hand rather than with `ansiEscapes.link()` because that
// wraps the sequence in a tmux DCS passthrough when running under tmux or
// screen, which `sanitizeAnsi()` strips, losing the cursor entirely. The
// marker only ever lives in the parallel string used to locate the cursor and
// is never written to the terminal, so it does not need passthrough.
let cursorMarkerOpen: string | undefined;
const getCursorMarkerOpen = () => {
	// A random per-process scheme keeps user links from matching the marker.
	// Built lazily to avoid potentially unnecessary overhead on startup
	cursorMarkerOpen ??= `\u{1B}]8;;ink+${randomBytes(8).toString('hex').toUpperCase()}://cursor\u{7}`;
	return cursorMarkerOpen;
};

const cursorMarkerClose = '\u{1B}]8;;\u{7}';

const wrapNextGrapheme = (
	text: string,
	atIndex: number,
): {wrapped: string; sequence: string} | undefined => {
	const afterCursor = text.slice(atIndex);
	let wrapped = text.slice(0, atIndex);
	for (const {index, token} of iterateAnsiGraphemes(afterCursor)) {
		if (token.type === 'grapheme') {
			const sequence = getCursorMarkerOpen() + token.value + cursorMarkerClose;
			return {
				wrapped:
					wrapped + sequence + text.slice(atIndex + index + token.value.length),
				sequence,
			};
		}

		wrapped += token.value;
	}

	// If we got here, there was no grapheme after the cursor
	// for us to wrap
	return undefined;
};

const isNextGraphemeNewline = (text: string, atIndex: number) => {
	for (const {token} of iterateAnsiGraphemes(text.slice(atIndex))) {
		if (token.type === 'grapheme') {
			return token.value === '\n' || token.value === '\r\n';
		}
	}

	return false;
};

export class InlineCursorHelper {
	public static withText(text: string) {
		const helper = new InlineCursorHelper();
		helper.text = text;
		return helper;
	}

	public static withCursorAtEndOfText(text: string) {
		const helper = new InlineCursorHelper();
		helper.text = text;
		helper.setCursorPosition();
		return helper;
	}

	private text = '';
	private cursorIndex: number | undefined;
	private cursorAtEnd = false;
	// The cursor sits right before a newline. A marker on the newline would be
	// lost when truncation cuts a later line, so the cursor is tracked by index
	// and located at the end of the text before it instead.
	private cursorAtLineEnd = false;

	private isTransformed = false;
	private textWithCursor: string | undefined;
	private cursorSequence: string | undefined;

	private ensureTextWithCursor() {
		if (this.textWithCursor !== undefined) {
			return this.textWithCursor;
		}

		let withCursor: string;
		if (this.cursorAtEnd) {
			withCursor = this.text;
		} else if (this.cursorIndex === undefined) {
			// No cursor
			return;
		} else if (isNextGraphemeNewline(this.text, this.cursorIndex)) {
			this.cursorAtLineEnd = true;
			withCursor = this.text;
		} else {
			const wrapped = wrapNextGrapheme(this.text, this.cursorIndex);
			if (wrapped === undefined) {
				// None next
				this.cursorAtEnd = true;
				return this.text;
			}

			const {wrapped: wrapResult, sequence} = wrapped;
			withCursor = wrapResult;
			this.cursorSequence = sequence;
		}

		this.textWithCursor = withCursor;
		return withCursor;
	}

	private resolveCursorIndex() {
		const withCursor = this.textWithCursor;
		if (withCursor === undefined) {
			// Easy case; no transform applied, our index is canonical
			return this.cursorIndex;
		}

		// A transform (especially, sanitizing) may have moved
		// the cursor from our index
		const {cursorSequence} = this;
		if (this.cursorAtLineEnd) {
			return this.cursorIndex;
		}

		if (cursorSequence === undefined) {
			// The cursor must have been at the end of the sanitized text
			return this.text.length;
		}

		const expectedToken = getAnsiCursorToken(cursorSequence);
		for (const {index, token} of iterateAnsiGraphemes(
			withoutEmptyMarkers(withCursor, expectedToken),
		)) {
			if (token.value === expectedToken) {
				return index;
			}
		}

		return undefined;
	}

	public get hasCursor() {
		return this.cursorAtEnd || this.cursorIndex !== undefined;
	}

	public append(text: string) {
		if (this.isTransformed) {
			throw new Error('Appending after transform is illegal?');
		}

		if (this.cursorAtEnd) {
			this.cursorIndex = this.text.length;
			this.cursorAtEnd = false;
		}

		this.text += text;
	}

	public appendHelper(other: InlineCursorHelper) {
		if (this.isTransformed) {
			throw new Error('Appending after transform is illegal?');
		}

		if (other.cursorAtEnd) {
			this.cursorAtEnd = true;
		} else {
			const resolved = other.resolveCursorIndex();
			if (resolved !== undefined) {
				this.cursorIndex = this.text.length + resolved;
			}
		}

		this.text += other.text;
	}

	public transform(handler: (text: string) => string) {
		this.isTransformed = true;
		const withCursor = this.ensureTextWithCursor();
		if (this.cursorAtLineEnd && this.cursorIndex !== undefined) {
			this.cursorIndex = handler(this.text.slice(0, this.cursorIndex)).length;
		}

		this.text = handler(this.text);
		this.textWithCursor =
			withCursor === undefined
				? undefined
				: this.cursorAtLineEnd
					? this.text
					: handler(withCursor);
	}

	/**
	Apply a transform that may rewrite content, like `<Transform>`. `transformed` is the result of running the transform over the current text. The cursor is placed on the same grapheme number in `transformed`, so transforms are expected to keep each grapheme at its position.
	*/
	public setTransformedContent(transformed: string) {
		const cursorIndex = this.cursorAtEnd
			? undefined
			: this.resolveCursorIndex();
		if (cursorIndex !== undefined) {
			this.cursorIndex = findGraphemeIndex(
				transformed,
				countGraphemes(this.text.slice(0, cursorIndex)),
			);
			this.cursorAtEnd = this.cursorIndex === undefined;
		}

		this.text = transformed;
		this.textWithCursor = undefined;
		this.cursorSequence = undefined;
		this.cursorAtLineEnd = false;
	}

	public setCursorPosition() {
		this.cursorIndex = undefined;
		this.cursorAtEnd = true;
	}

	public locateCursorPosition(): CursorPosition | undefined {
		if (this.cursorAtEnd) {
			return getPositionWhen(this.text, () => false);
		}

		this.ensureTextWithCursor();
		if (this.cursorAtLineEnd && this.cursorIndex !== undefined) {
			return getPositionWhen(this.text.slice(0, this.cursorIndex), () => false);
		}

		const {cursorSequence, textWithCursor: withCursor} = this;
		if (withCursor === undefined || cursorSequence === undefined) {
			return undefined;
		}

		// NOTE: This works because the first chunk of the ansi
		// sequence carries our ink+<HEX>://cursor emblem.
		const valueToFind = getAnsiCursorToken(cursorSequence);
		const {x, y, found} = getPositionWhen(
			withoutEmptyMarkers(withCursor, valueToFind),
			token => token.value === valueToFind,
		);
		return found ? {x, y} : undefined;
	}
}

// A glyph wider than its box leaves the wrapper reopening the link at the end
// of the previous row with nothing inside it.
const withoutEmptyMarkers = (text: string, markerOpen: string) =>
	text.replaceAll(markerOpen + cursorMarkerClose, '');

const getPositionWhen = (
	text: string,
	isTokenMatched: (
		token: AnsiToken | {type: 'grapheme'; value: string},
	) => boolean,
) => {
	let x = 0;
	let y = 0;
	for (const {token} of iterateAnsiGraphemes(text)) {
		if (isTokenMatched(token)) {
			return {x, y, found: true};
		}

		if (token.value === '\n') {
			x = 0;
			++y;
			continue;
		}

		if (token.type === 'grapheme') {
			x += stringWidth(token.value);
		}
	}

	return {x, y, found: false};
};

const countGraphemes = (text: string) => {
	let count = 0;
	for (const {token} of iterateAnsiGraphemes(text)) {
		if (token.type === 'grapheme') {
			++count;
		}
	}

	return count;
};

const findGraphemeIndex = (text: string, graphemeNumber: number) => {
	let count = 0;
	for (const {index, token} of iterateAnsiGraphemes(text)) {
		if (token.type !== 'grapheme') {
			continue;
		}

		if (count === graphemeNumber) {
			return index;
		}

		++count;
	}

	return undefined;
};

const getAnsiCursorToken = (linkString: string) => {
	const firstItem = iterateAnsiGraphemes(linkString).next();
	if (firstItem.done === true) {
		throw new Error('No ansi found in link string?');
	}

	return firstItem.value.token.value;
};

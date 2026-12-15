import React from 'react';
import {
	render,
	Box,
	Text,
	useInput,
	Cursor,
	type CursorPosition,
} from '../../src/index.js';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

// The start of the grapheme that ends at `index`.
const previousBoundary = (text: string, index: number): number =>
	segmenter.segment(text).containing(index - 1)?.index ?? 0;

// `index` if it is a grapheme boundary, otherwise the end of the grapheme it is inside.
const boundaryAtOrAfter = (text: string, index: number): number => {
	const grapheme = segmenter.segment(text).containing(index);
	return !grapheme || grapheme.index === index
		? index
		: grapheme.index + grapheme.segment.length;
};

let handleCursorUpdated: (pos: CursorPosition | undefined) => void;

function App() {
	// `cursor` is a string index that always sits on a grapheme boundary.
	const [state, setState] = React.useState({text: '', cursor: 0});
	const {text, cursor} = state;
	const [cursorPos, setCursorPos] = React.useState<
		CursorPosition | undefined
	>();
	handleCursorUpdated = setCursorPos;

	// Several keys can arrive before the next render, so every edit is computed from the previous state.
	useInput((input, key) => {
		if (key.leftArrow) {
			setState(previous => ({
				...previous,
				cursor: previousBoundary(previous.text, previous.cursor),
			}));
			return;
		}

		if (key.rightArrow) {
			setState(previous => ({
				...previous,
				cursor: boundaryAtOrAfter(
					previous.text,
					Math.min(previous.cursor + 1, previous.text.length),
				),
			}));
			return;
		}

		if (key.backspace) {
			setState(previous => {
				const start = previousBoundary(previous.text, previous.cursor);
				const nextText =
					previous.text.slice(0, start) + previous.text.slice(previous.cursor);
				return {
					text: nextText,
					// Removing a grapheme can join the ones around it, for example a letter between an emoji and a skin tone modifier.
					cursor: boundaryAtOrAfter(nextText, start),
				};
			});
			return;
		}

		// Pasted text can contain tabs and newlines, so this single-line input drops them. That also drops Enter.
		const printable = input.replaceAll(/\p{Control}/gu, '');

		if (printable !== '' && !key.ctrl && !key.meta) {
			setState(previous => {
				const nextText =
					previous.text.slice(0, previous.cursor) +
					printable +
					previous.text.slice(previous.cursor);
				return {
					text: nextText,
					// The input can join the grapheme after it, for example a regional indicator typed before another one.
					cursor: boundaryAtOrAfter(
						nextText,
						previous.cursor + printable.length,
					),
				};
			});
		}
	});

	const before = text.slice(0, cursor);
	const after = text.slice(cursor);

	const posString =
		cursorPos === undefined ? 'N/A' : `${cursorPos.x},${cursorPos.y}`;

	return (
		<Box flexDirection="column">
			<Text>Type Korean (Ctrl+C to exit):</Text>
			<Text>Text length: {text.length}</Text>
			<Text>Cursor Index: {cursor}</Text>
			<Text>CursorPosition: {posString}</Text>
			<Box width={5}>
				<Text>
					{'> '}
					{before}
					<Cursor />
					{after}{' '}
				</Text>
			</Box>
		</Box>
	);
}

render(<App />, {
	onCursorUpdated(cursorPosition) {
		handleCursorUpdated(cursorPosition);
	},
});

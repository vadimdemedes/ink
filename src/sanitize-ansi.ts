import {hasAnsiControlCharacters, tokenizeAnsi} from './ansi-tokenizer.js';

const sgrParametersRegex = /^[\d:;]*$/;
// ESC, CAN, SUB or a C1 control inside the parameters or URI ends the OSC in the terminal, so whatever follows would run as its own escape sequence. The other C0 controls and DEL do not end it, but Ink counts a line feed in the URI as a row, a tab in it is expanded into spaces, `wrap-ansi` wraps through a hyperlink that contains any other of them, and the incremental writer splits the frame at a line feed inside it. So a hyperlink with any control character in its parameters or URI is dropped and its text is kept.
// A semicolon precedes the parameters and another one precedes the URI. With only the first, `@alcalzone/ansi-tokenize` looks for the second in what follows the hyperlink, so it reads the text up to the closing sequence as part of the code and that text is lost.
const hyperlinkRegex =
	// eslint-disable-next-line no-control-regex, regexp/no-control-character -- OSC introducers and terminators are control characters.
	/^(?:\u{1B}\]|\u{9D})8;[^\p{Control};]*;\P{Control}*(?:\u{7}|\u{1B}\\|\u{9C})$/u;
// Terminals print nothing for C0 controls and DEL, so strip them; tabs and newlines carry layout. ESC and C1 never reach text tokens, the tokenizer owns them.
const controlCharactersRegex = /(?![\t\n])\p{Control}/gu;
const leadingMarksRegex = /^\p{Mark}+/u;

// @alcalzone/ansi-tokenize only accepts `[0-9;]` SGR parameters and renders anything else as visible cells, so colon sub-parameters are rewritten before layout.
// 256-color and truecolor forms map losslessly to the semicolon form, underline styles (`4:n`) degrade to plain underline, everything else (underline color `58:...`, malformed color forms) is dropped.
const normalizeParameter = (parameter: string): string | undefined => {
	const parts = parameter.split(':');
	if (parts.length === 1) {
		// Terminals read a parameter as a number, and an empty one as 0. `@alcalzone/ansi-tokenize` compares strings, so it only knows a reset as `ESC[0m`, while `git` and `grep` write `ESC[m`.
		return parameter === '' ? '0' : parameter.replace(/^0+(?=\d)/, '');
	}

	if (parts[0] === '4') {
		return parts[1] === '0' || parts[1] === '' ? '24' : '4';
	}

	if (parts[0] !== '38' && parts[0] !== '48') {
		return undefined;
	}

	if (parts[1] === '5' && parts.length === 3) {
		return parts.join(';');
	}

	if (parts[1] === '2') {
		// Drop an empty or default color space id.
		if (parts.length === 6 && (parts[2] === '' || parts[2] === '0')) {
			parts.splice(2, 1);
		}

		if (parts.length === 5) {
			return parts.join(';');
		}
	}

	return undefined;
};

// Strip ANSI escape sequences that would conflict with Ink's layout.
// Preserved: SGR sequences (colors, bold, etc. - end with 'm') and
// OSC 8 hyperlinks (ESC ] or C1 OSC) that have both separators and no control characters in their payload.
// Stripped: cursor movement, screen clearing, and other control sequences.
// Combining marks share their base character's cell, so SGR sequences and hyperlinks are deferred until after the marks. Otherwise ANSI tokenization reads the marks as part of the escape sequence, or as a character of their own that takes up a cell.
const sanitizeAnsi = (text: string): string => {
	if (!hasAnsiControlCharacters(text)) {
		return text.replaceAll(controlCharactersRegex, '');
	}

	let output = '';
	let pendingStyles = '';

	for (const token of tokenizeAnsi(text)) {
		if (token.type === 'text') {
			const value = token.value.replaceAll(controlCharactersRegex, '');
			const marks = leadingMarksRegex.exec(value)?.[0] ?? '';
			output += marks;

			if (value.length > marks.length) {
				output += pendingStyles + value.slice(marks.length);
				pendingStyles = '';
			}

			continue;
		}

		if (token.type === 'osc') {
			if (hyperlinkRegex.test(token.value)) {
				pendingStyles += token.value;
			}

			continue;
		}

		if (
			token.type !== 'csi' ||
			token.finalCharacter !== 'm' ||
			token.intermediateString !== '' ||
			!sgrParametersRegex.test(token.parameterString)
		) {
			continue;
		}

		const parameters = token.parameterString
			.split(';')
			.map(parameter => normalizeParameter(parameter))
			.filter(parameter => parameter !== undefined);

		if (parameters.length > 0) {
			pendingStyles += `\u{1B}[${parameters.join(';')}m`;
		}
	}

	return output + pendingStyles;
};

// Measurement and styling dependencies understand the ESC forms of these C1 controls.
export const normalizeC1Controls = (text: string): string =>
	text
		.replaceAll('\u{9B}', '\u{1B}[')
		.replaceAll('\u{9D}', '\u{1B}]')
		.replaceAll('\u{9C}', '\u{1B}\\');

export default sanitizeAnsi;

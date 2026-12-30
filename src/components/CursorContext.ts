import {createContext} from 'react';
import {type CursorPosition, type CursorShape} from '../log-update.js';

export type Props = {
	/**
	Set the cursor position relative to the Ink output and make `owner` its only owner.

	Pass `undefined` to release the position, which hides the cursor if `owner` still owns it and does nothing otherwise.
	*/
	readonly setCursorPosition: (
		position: CursorPosition | undefined,
		owner: unknown,
	) => void;

	/**
	Set the cursor shape (DECSCUSR) and make `owner` its only owner.

	Pass `undefined` to release the shape, which restores the terminal's own shape if `owner` still owns it and does nothing otherwise.
	*/
	readonly setCursorShape: (
		shape: CursorShape | undefined,
		owner: unknown,
	) => void;
};

// eslint-disable-next-line @typescript-eslint/naming-convention
const CursorContext = createContext<Props>({
	setCursorPosition() {},
	setCursorShape() {},
});

CursorContext.displayName = 'InternalCursorContext';

export default CursorContext;

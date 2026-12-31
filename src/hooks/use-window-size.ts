import {useState, useLayoutEffect} from 'react';
import {getWindowSize} from '../utils.js';
import instances from '../instances.js';
import useStdout from './use-stdout.js';

/**
Dimensions of the terminal window.
*/
export type WindowSize = {
	/**
	Number of columns (horizontal character cells).
	*/
	readonly columns: number;

	/**
	Number of rows (vertical character cells).
	*/
	readonly rows: number;
};

/**
A React hook that returns the current terminal window dimensions and re-renders the component whenever the terminal is resized.
*/
const useWindowSize = (): WindowSize => {
	const {stdout} = useStdout();
	const [size, setSize] = useState<WindowSize>(() => getWindowSize(stdout));

	// A resize can arrive after the first paint but before passive effects run.
	useLayoutEffect(() => {
		const listeners = instances.get(stdout)?.windowSizeListeners;
		if (listeners) {
			listeners.add(setSize);
			const current = getWindowSize(stdout);
			setSize(previous =>
				previous.columns === current.columns && previous.rows === current.rows
					? previous
					: current,
			);
			return () => {
				listeners.delete(setSize);
			};
		}

		const onResize = () => {
			setSize(getWindowSize(stdout));
		};

		stdout.on('resize', onResize);
		onResize();

		return () => {
			stdout.off('resize', onResize);
		};
	}, [stdout]);

	return size;
};

export default useWindowSize;

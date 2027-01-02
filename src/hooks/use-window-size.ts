import {useState, useEffect, useLayoutEffect} from 'react';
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
	const listeners = instances.get(stdout)?.windowSizeListeners;
	const [size, setSize] = useState<WindowSize>(() => getWindowSize(stdout));

	// Subscribe before the first paint, since a resize can arrive before passive effects run.
	// Unsubscribe in the passive cleanup below so hiding the tree with Suspense keeps it listening.
	useLayoutEffect(() => {
		if (!listeners) {
			return;
		}

		listeners.add(setSize);
		const current = getWindowSize(stdout);
		setSize(previous =>
			previous.columns === current.columns && previous.rows === current.rows
				? previous
				: current,
		);
	}, [stdout, listeners]);

	useEffect(() => {
		if (listeners) {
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
	}, [stdout, listeners]);

	return size;
};

export default useWindowSize;

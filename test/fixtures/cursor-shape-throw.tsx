import React, {useEffect, useState} from 'react';
import {render, Text, useCursor} from '../../src/index.js';

function Crash(): React.ReactNode {
	throw new Error('errored');
}

function App() {
	const [isCrashing, setIsCrashing] = useState(false);
	useCursor({shape: 'bar'});

	useEffect(() => {
		// Throw on a later render, after the first frame wrote the cursor shape.
		const timer = setTimeout(() => {
			setIsCrashing(true);
		}, 50);

		return () => {
			clearTimeout(timer);
		};
	}, []);

	return isCrashing ? <Crash /> : <Text>Hello World</Text>;
}

const app = render(<App />, {interactive: true});

try {
	await app.waitUntilExit();
} catch (error: unknown) {
	console.log((error as Error).message);
}

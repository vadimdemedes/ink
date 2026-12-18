import React from 'react';
import {render, Text, useCursor} from '../../src/index.js';

function App() {
	useCursor({shape: 'bar'});
	return <Text>Hello World</Text>;
}

render(<App />, {interactive: true});

// Keep the process alive, so it can only exit from the signal.
setInterval(() => {}, 1000);

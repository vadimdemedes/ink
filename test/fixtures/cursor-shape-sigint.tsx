import React from 'react';
import {render, Text, useCursor} from '../../src/index.js';

function App() {
	useCursor({shape: 'bar'});
	return <Text>Hello World</Text>;
}

render(<App />);

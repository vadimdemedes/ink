import Yoga, {type Node as YogaNode, type MeasureMode} from 'yoga-layout';
import measureText from './measure-text.js';
import applyStyles, {type Styles} from './styles.js';
import wrapText from './wrap-text.js';
import squashTextNodes from './squash-text-nodes.js';
import {type OutputTransformer} from './render-node-to-output.js';

type InkNode = {
	parentNode: DOMElement | undefined;
	yogaNode?: YogaNode;
	internal_static?: boolean;
	style: Styles;
};

type LayoutListener = () => void;

export type TextName = '#text';
export type ElementNames =
	'ink-root' | 'ink-box' | 'ink-text' | 'ink-virtual-text';

export type NodeNames = ElementNames | TextName;

// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMElement = {
	nodeName: ElementNames;
	attributes: Record<string, DOMNodeAttribute>;
	childNodes: DOMNode[];
	internal_transform?: OutputTransformer;

	internal_accessibility?: {
		role?:
			| 'button'
			| 'checkbox'
			| 'combobox'
			| 'list'
			| 'listbox'
			| 'listitem'
			| 'menu'
			| 'menuitem'
			| 'option'
			| 'progressbar'
			| 'radio'
			| 'radiogroup'
			| 'tab'
			| 'tablist'
			| 'table'
			| 'textbox'
			| 'timer'
			| 'toolbar';
		state?: {
			busy?: boolean;
			checked?: boolean;
			disabled?: boolean;
			expanded?: boolean;
			multiline?: boolean;
			multiselectable?: boolean;
			readonly?: boolean;
			required?: boolean;
			selected?: boolean;
		};
	};

	// Internal properties
	isHidden?: boolean;
	isStaticDirty?: boolean;
	// Set while React is mutating the tree for a commit. The tree and its layout do not match until the commit is done, so nothing may render it.
	isCommitInProgress?: boolean;
	staticNode?: DOMElement;
	// Tracks the previous commit's `staticNode` so the reconciler can detect identity changes (mount, unmount, key-driven remount) and reset the accumulated static output.
	previousStaticNode?: DOMElement;
	onComputeLayout?: () => void;
	onRender?: () => void;
	onImmediateRender?: () => void;
	// Returns whether the paint was dealt with. If not, it is called again before the next passive effects.
	onBeforePassiveEffects?: () => boolean;
	onStaticChange?: () => void;
	internal_layoutListeners?: Set<LayoutListener>;
} & InkNode;

export type TextNode = {
	nodeName: TextName;
	nodeValue: string;
} & InkNode;

// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMNode<T = {nodeName: NodeNames}> = T extends {
	nodeName: infer U;
}
	? U extends '#text'
		? TextNode
		: DOMElement
	: never;

// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMNodeAttribute = boolean | string | number;

export const createNode = (nodeName: ElementNames): DOMElement => {
	const node: DOMElement = {
		nodeName,
		style: {},
		attributes: {},
		childNodes: [],
		parentNode: undefined,
		// Only the root is created outside React's render phase. Every other node gets its Yoga node in `createYogaSubtree` when it is attached.
		yogaNode: nodeName === 'ink-root' ? Yoga.Node.create() : undefined,
		// eslint-disable-next-line @typescript-eslint/naming-convention
		internal_accessibility: {},
	};

	return node;
};

const styleValidationNode = Yoga.Node.create();

/**
Yoga throws for a style value it can't use. A node has no Yoga node yet while React renders, so its style is applied to a spare one there, which keeps that error in the render phase, where error boundaries catch it.
*/
export const validateStyle = (style: Styles): void => {
	applyStyles(styleValidationNode, style);
};

/**
Create the Yoga nodes of a subtree that is being attached to a tree that has them.

React creates host nodes in the render phase and drops them without notice when it throws that render away (a sibling suspended, an error boundary caught an error, a transition was interrupted). Yoga nodes are WASM memory that is only freed when a committed node is removed, so they are created here, in the commit phase, from what the DOM nodes already store.
*/
const createYogaSubtree = (node: DOMNode): void => {
	if (
		node.yogaNode !== undefined ||
		node.nodeName === '#text' ||
		node.nodeName === 'ink-virtual-text'
	) {
		return;
	}

	const yogaNode = Yoga.Node.create();
	node.yogaNode = yogaNode;
	applyStyles(yogaNode, node.style);

	// React hides the content of a hidden `<Activity>` before the subtree around it is attached.
	if (node.isHidden) {
		yogaNode.setDisplay(Yoga.DISPLAY_NONE);
	}

	if (node.nodeName === 'ink-text') {
		yogaNode.setMeasureFunc(measureTextNode.bind(null, node));
	}

	for (const childNode of node.childNodes) {
		createYogaSubtree(childNode);

		if (childNode.yogaNode) {
			yogaNode.insertChild(childNode.yogaNode, yogaNode.getChildCount());
		}
	}
};

export const appendChildNode = (
	node: DOMElement,
	childNode: DOMElement,
): void => {
	if (childNode.parentNode) {
		removeChildNode(childNode.parentNode, childNode);
	}

	childNode.parentNode = node;
	node.childNodes.push(childNode);

	if (node.yogaNode) {
		createYogaSubtree(childNode);
	}

	if (childNode.yogaNode) {
		node.yogaNode?.insertChild(
			childNode.yogaNode,
			node.yogaNode.getChildCount(),
		);
	}

	if (node.nodeName === 'ink-text' || node.nodeName === 'ink-virtual-text') {
		markNodeAsDirty(node);
	}
};

export const insertBeforeNode = (
	node: DOMElement,
	newChildNode: DOMNode,
	beforeChildNode: DOMNode,
): void => {
	if (newChildNode.parentNode) {
		removeChildNode(newChildNode.parentNode, newChildNode);
	}

	newChildNode.parentNode = node;

	if (node.yogaNode) {
		createYogaSubtree(newChildNode);
	}

	const index = node.childNodes.indexOf(beforeChildNode);
	if (index >= 0) {
		node.childNodes.splice(index, 0, newChildNode);
		if (newChildNode.yogaNode) {
			node.yogaNode?.insertChild(newChildNode.yogaNode, index);
		}
	} else {
		node.childNodes.push(newChildNode);

		if (newChildNode.yogaNode) {
			node.yogaNode?.insertChild(
				newChildNode.yogaNode,
				node.yogaNode.getChildCount(),
			);
		}
	}

	if (node.nodeName === 'ink-text' || node.nodeName === 'ink-virtual-text') {
		markNodeAsDirty(node);
	}
};

export const removeChildNode = (
	node: DOMElement,
	removedNode: DOMNode,
): void => {
	if (removedNode.yogaNode) {
		removedNode.parentNode?.yogaNode?.removeChild(removedNode.yogaNode);
	}

	removedNode.parentNode = undefined;

	const index = node.childNodes.indexOf(removedNode);
	if (index >= 0) {
		node.childNodes.splice(index, 1);
	}

	if (node.nodeName === 'ink-text' || node.nodeName === 'ink-virtual-text') {
		markNodeAsDirty(node);
	}
};

const nullifyYogaNodes = (node: DOMNode): void => {
	node.yogaNode = undefined;

	if (node.nodeName !== '#text') {
		for (const childNode of node.childNodes) {
			nullifyYogaNodes(childNode);
		}
	}
};

/**
Free the Yoga (WASM) memory of a removed subtree, then drop the `yogaNode`
reference on every DOM node within it.

`freeRecursive()` releases the WASM memory but leaves each JS wrapper object
truthy, so every `?.yogaNode` guard in the codebase would still pass and then
trap on a use-after-free when the wrapper is dereferenced (see
QwenLM/qwen-code#6820). Nulling the references makes those guards effective and
turns any lingering access into a safe no-op.
*/
export const freeYogaSubtree = (removedNode: DOMNode): void => {
	removedNode.yogaNode?.unsetMeasureFunc();
	removedNode.yogaNode?.freeRecursive();
	nullifyYogaNodes(removedNode);
};

export const setAttribute = (
	node: DOMElement,
	key: string,
	value: DOMNodeAttribute,
): void => {
	if (key === 'internal_accessibility') {
		node.internal_accessibility = value as DOMElement['internal_accessibility'];
		return;
	}

	node.attributes[key] = value;
};

/**
Update a text transform and invalidate measurements that include its output.
*/
export const setTransform = (
	node: DOMElement,
	transform: OutputTransformer | undefined,
): void => {
	node.internal_transform = transform;

	// Nested transforms contribute to the enclosing text node's measured content.
	if (node.nodeName === 'ink-virtual-text') {
		markNodeAsDirty(node);
	}
};

export const setStyle = (node: DOMNode, style?: Styles): void => {
	if (node.nodeName === 'ink-text' && node.style.textWrap !== style?.textWrap) {
		// Wrapping changes text measurements without changing any Yoga style.
		node.yogaNode?.markDirty();
	}

	// Rendering code assumes style is always an object.
	node.style = style ?? {};
};

export const createTextNode = (text: string): TextNode => {
	const node: TextNode = {
		nodeName: '#text',
		nodeValue: text,
		yogaNode: undefined,
		parentNode: undefined,
		style: {},
	};

	setTextNodeValue(node, text);

	return node;
};

const measureTextNode = function (
	node: DOMNode,
	width: number,
	widthMode: MeasureMode,
): {width: number; height: number} {
	const text =
		node.nodeName === '#text' ? node.nodeValue : squashTextNodes(node);

	const dimensions = measureText(text);

	// An unconstrained Yoga measurement requests the natural size, not wrapping or truncation at its NaN width.
	// Text fits into container, no need to wrap
	if (widthMode === Yoga.MEASURE_MODE_UNDEFINED || dimensions.width <= width) {
		return dimensions;
	}

	const textWrap = node.style?.textWrap ?? 'wrap';
	const wrappedText = wrapText(text, width, textWrap);
	const wrappedDimensions = measureText(wrappedText);

	// Reserve the truncation width so rendering does not truncate again at a narrower width when a wide character leaves an unused column.
	return textWrap.startsWith('truncate')
		? {width, height: wrappedDimensions.height}
		: wrappedDimensions;
};

const findClosestYogaNode = (node?: DOMNode): YogaNode | undefined =>
	node?.parentNode
		? (node.yogaNode ?? findClosestYogaNode(node.parentNode))
		: undefined;

const markNodeAsDirty = (node?: DOMNode): void => {
	// Mark closest Yoga node as dirty to measure text dimensions again
	const yogaNode = findClosestYogaNode(node);
	yogaNode?.markDirty();
};

export const setNodeHidden = (node: DOMElement, isHidden: boolean): void => {
	node.isHidden = isHidden;
	node.yogaNode?.setDisplay(
		isHidden || node.style.display === 'none'
			? Yoga.DISPLAY_NONE
			: Yoga.DISPLAY_FLEX,
	);

	if (node.nodeName === 'ink-virtual-text') {
		markNodeAsDirty(node);
	}
};

export const setTextNodeValue = (node: TextNode, text: string): void => {
	if (typeof text !== 'string') {
		// eslint-disable-next-line unicorn/no-useless-coercion -- Runtime guard for callers that pass non-string values despite the type.
		text = String(text);
	}

	node.nodeValue = text;
	markNodeAsDirty(node);
};

export const addLayoutListener = (
	rootNode: DOMElement,
	listener: LayoutListener,
): (() => void) => {
	if (rootNode.nodeName !== 'ink-root') {
		return () => {};
	}

	rootNode.internal_layoutListeners ??= new Set();
	rootNode.internal_layoutListeners.add(listener);

	return () => {
		rootNode.internal_layoutListeners?.delete(listener);
	};
};

export const emitLayoutListeners = (rootNode: DOMElement): void => {
	if (rootNode.nodeName !== 'ink-root' || !rootNode.internal_layoutListeners) {
		return;
	}

	for (const listener of rootNode.internal_layoutListeners) {
		listener();
	}
};

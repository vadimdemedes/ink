import process from 'node:process';
import React, {type ReactNode} from 'react';
import throttle from 'es-toolkit/compat/throttle';
import type {DebouncedFunc} from 'es-toolkit/compat';
import ansiEscapes from 'ansi-escapes';
import isInCi from 'is-in-ci';
import autoBind from 'auto-bind';
import signalExit from 'signal-exit';
import patchConsole from 'patch-console';
import {LegacyRoot, ConcurrentRoot} from 'react-reconciler/constants.js';
import {type FiberRoot} from 'react-reconciler';
import Yoga from 'yoga-layout';
import wrapAnsi from 'wrap-ansi';
import {getWindowSize} from './utils.js';
import reconciler, {connectToDevTools} from './reconciler.js';
import render, {renderStaticOutput} from './renderer.js';
import * as dom from './dom.js';
import {
	buildEraseFromCursor,
	cursorPositionChanged,
	hideCursorEscape,
	showCursorEscape,
} from './cursor-helpers.js';
import logUpdate, {type LogUpdate, type CursorPosition} from './log-update.js';
import {bsu, esu, shouldSynchronize} from './write-synchronized.js';
import instances from './instances.js';
import App from './components/App.js';
import RootNodeContext from './components/RootNodeContext.js';
import {type TerminalSuspension} from './components/AppContext.js';
import {AccessibilityContext} from './components/AccessibilityContext.js';
import {
	type KittyKeyboardOptions,
	type KittyFlagName,
	resolveFlags,
} from './kitty-keyboard.js';
import {isTty, type OutputStream} from './stream.js';

const noop = () => {};

// Captured at load, so a fake clock installed later does not hold back a paint.
const scheduleMicrotask = queueMicrotask;

const yieldImmediate = async () =>
	new Promise<void>(resolve => {
		setImmediate(resolve);
	});

// Windows consoles scroll the buffer when the bottom-right cell is written,
// unlike xterm-like terminals which defer the wrap. That extra scroll
// desynchronizes the incremental erase used for frames that exactly fill the
// viewport, leaving stale copies of previous frames behind (#969). Keep the
// pre-7.0 behavior of fully clearing between fullscreen frames there.
const isWindowsConsole = process.platform === 'win32';

// Full-clear path (see `shouldClearTerminalForFrame`). It must clear only
// what is visible: `ansiEscapes.clearTerminal` emits CSI 3J, which erases the
// terminal's scrollback, and both it and `ansiEscapes.clearViewport` emit
// CSI 2J, which VS Code and Windows Terminal handle by pushing the viewport
// into scrollback first (#935). Exported so tests assert against the real
// sequence rather than a copy.
export const homeAndEraseDown =
	ansiEscapes.cursorTo(0, 0) + ansiEscapes.eraseDown;

// Terminals keep the cursor position when they switch buffers, so without the home the first frame draws from wherever the shell prompt was. Exported so tests assert against the real sequence.
export const enterAlternativeScreenAtHome =
	ansiEscapes.enterAlternativeScreen + ansiEscapes.cursorTo(0, 0);

// A frame taller than the alternate screen it was drawn into lost its top rows, and with no scrollback a terminal that gains rows cannot bring them back, so the frame stays cut off until it is drawn again. On the primary screen the terminal restores them from scrollback, and drawing the frame again there could erase a line above it or push another copy of its top rows into scrollback.
const wasFrameCutOff = ({
	isAlternateScreen,
	previousOutputHeight,
	previousViewportRows,
}: {
	isAlternateScreen: boolean;
	previousOutputHeight: number;
	previousViewportRows: number;
}): boolean => isAlternateScreen && previousOutputHeight > previousViewportRows;

const shouldClearTerminalForFrame = ({
	isStdoutTty,
	isAlternateScreen,
	viewportRows,
	previousViewportRows,
	previousOutputHeight,
	nextOutputHeight,
	isCursorShown,
	isUnmounting,
}: {
	isStdoutTty: boolean;
	isAlternateScreen: boolean;
	viewportRows: number;
	previousViewportRows: number;
	previousOutputHeight: number;
	nextOutputHeight: number;
	isCursorShown: boolean;
	isUnmounting: boolean;
}): boolean => {
	if (!isStdoutTty) {
		return false;
	}

	const wasFullscreen = previousOutputHeight >= viewportRows;
	const isFullscreen = nextOutputHeight >= viewportRows;

	if (isWindowsConsole && (wasFullscreen || isFullscreen)) {
		return true;
	}

	const hadPreviousFrame = previousOutputHeight > 0;
	const wasCutOff = wasFrameCutOff({
		isAlternateScreen,
		previousOutputHeight,
		previousViewportRows,
	});
	const wasOverflowing = previousOutputHeight > viewportRows || wasCutOff;
	const isOverflowing = nextOutputHeight > viewportRows;
	const isLeavingFullscreen = wasFullscreen && nextOutputHeight < viewportRows;
	const isViewportShrinking = viewportRows < previousViewportRows;
	const shouldClearOnUnmount = isUnmounting && wasFullscreen;

	return (
		// Overflowing frames still need full clear fallback.
		wasOverflowing ||
		(isOverflowing && hadPreviousFrame) ||
		// Clear when shrinking from fullscreen to non-fullscreen output.
		isLeavingFullscreen ||
		// A terminal that loses rows scrolls only as far as it must to keep the cursor on screen, so the frame is cut only when it fills the new viewport. Then the cursor-relative diff no longer lines up with what is on screen. A useCursor() position leaves the cursor inside the frame, so the terminal drops the frame rows below it first, even when the frame still fits. `resized` repaints that case itself, but a frame committed before the resize event gets here first.
		(isViewportShrinking && (wasFullscreen || isCursorShown)) ||
		// Preserve legacy unmount behavior for fullscreen frames: final teardown
		// render should clear once to avoid leaving a scrolled viewport state.
		shouldClearOnUnmount
	);
};

const isErrorInput = (value: unknown): value is Error =>
	value instanceof Error ||
	Object.prototype.toString.call(value) === '[object Error]';

const getWritableStreamState = (stdout: OutputStream) => {
	const canWriteToStdout =
		!stdout.destroyed && !stdout.writableEnded && (stdout.writable ?? true);

	return {
		canWriteToStdout,
	};
};

const settleThrottle = (
	throttled: unknown,
	canWriteToStdout: boolean,
): void => {
	if (
		throttled === undefined ||
		throttled === null ||
		typeof (throttled as {flush?: unknown}).flush !== 'function'
	) {
		return;
	}

	const throttledValue = throttled as {
		flush: () => void;
		cancel?: () => void;
	};

	if (canWriteToStdout) {
		throttledValue.flush();
	} else if (typeof throttledValue.cancel === 'function') {
		throttledValue.cancel();
	}
};

// Mounted instances share one `exit` listener, added with the first and removed with the last, so that many instances do not add up to a `MaxListenersExceededWarning`.
const mountedInstances = new Set<Ink>();

const unmountMountedInstances = (code: number): void => {
	// Iterate over a copy, so an instance that is rendered while these unmount is left alone, as it was when every instance had its own listener.
	for (const instance of new Set(mountedInstances)) {
		instance.unmount(code);
	}
};

// Instances with a pending `waitUntilExit()` share one `beforeExit` listener for the same reason, added when the first starts waiting and removed when the last unmounts.
const instancesAwaitingExit = new Map<Ink, boolean>();

const unmountInstancesAwaitingExit = (): void => {
	// An instance that started waiting in this tick is left for the next `beforeExit`. During an emit that is one that started waiting in an earlier `beforeExit` listener, which is left alone as it was when every instance had its own listener.
	for (const [instance, wasWaitingBeforeThisTick] of instancesAwaitingExit) {
		if (wasWaitingBeforeThisTick) {
			instance.unmount();
		}
	}
};

/**
Performance metrics for a render operation.
*/
export type RenderMetrics = {
	/**
	Time spent rendering in milliseconds.
	*/
	renderTime: number;
};

export type Options = {
	stdout: OutputStream;
	stdin: NodeJS.ReadableStream;
	stderr: OutputStream;
	debug: boolean;
	exitOnCtrlC: boolean;
	patchConsole: boolean;
	onRender?: (metrics: RenderMetrics) => void;
	onCursorUpdated?: (cursor: CursorPosition | undefined) => void;
	isScreenReaderEnabled?: boolean;
	waitUntilExit?: () => Promise<unknown>;
	maxFps?: number;
	incrementalRendering?: boolean;

	/**
	Enable React Concurrent Rendering mode.

	When enabled:
	- Suspense boundaries work correctly with async data
	- `useTransition` and `useDeferredValue` are fully functional
	- Updates can be interrupted for higher priority work

	Note: Concurrent mode changes the timing of renders. Some tests may need to use `act()` to properly await updates. Reusing the same stdout across multiple `render()` calls without unmounting is unsupported. Call `unmount()` first if you need to change the rendering mode or create a fresh instance.

	@default false
	@experimental
	*/
	concurrent?: boolean;
	kittyKeyboard?: KittyKeyboardOptions;

	/**
	Override automatic interactive mode detection.

	By default, Ink detects whether the environment is interactive based on CI detection (via [`is-in-ci`](https://github.com/sindresorhus/is-in-ci)) and `stdout.isTTY`. Most users should not need to set this.

	When non-interactive, Ink disables ANSI erase sequences, cursor manipulation, synchronized output, resize handling, and kitty keyboard auto-detection, writing only the final frame at unmount.

	Set to `false` to force non-interactive mode or `true` to force interactive mode when the automatic detection doesn't suit your use case.

	Note: Reusing the same stdout across multiple `render()` calls without unmounting is unsupported. Call `unmount()` first if you need to change this option or create a fresh instance.

	Default: `true` (`false` if in CI or `stdout.isTTY` is falsy)

	@see {@link RenderOptions.interactive}
	*/
	interactive?: boolean;

	/**
	Render the app in the terminal's alternate screen buffer. When enabled, the app renders on a separate screen, and the original terminal content is restored when the app exits. This is the same mechanism used by programs like vim, htop, and less.

	Note: The terminal's scrollback buffer is not available while in the alternate screen. This is standard terminal behavior; programs like vim use the alternate screen specifically to avoid polluting the user's scrollback history.

	Note: Ink intentionally treats alternate-screen teardown output as disposable. It does not preserve or replay teardown-time frames, hook writes, or `console.*` output after restoring the primary screen.

	Only works in interactive mode. Ignored when `interactive` is `false` or in a non-interactive environment (CI, piped stdout).

	Note: Reusing the same stdout across multiple `render()` calls without unmounting is unsupported. Call `unmount()` first if you need to change this option or create a fresh instance.

	@default false

	@see {@link RenderOptions.alternateScreen}
	*/
	alternateScreen?: boolean;
};

export default class Ink {
	private readonly options: Options;
	private readonly log: LogUpdate;
	// Set by `useCursor`. Persists across frames until the hook changes it.
	private hookCursorPosition: CursorPosition | undefined;
	// Where the last rendered frame placed a `<Cursor />`, if any.
	private componentCursorPosition: CursorPosition | undefined;
	// How many `<Cursor />` elements are mounted, for detecting mixed modes.
	private cursorElementCount = 0;
	// The effective cursor position.
	private cursorPosition: CursorPosition | undefined;
	private readonly throttledLog:
		LogUpdate | DebouncedFunc<(output: string) => void>;

	private readonly isScreenReaderEnabled: boolean;
	// Created once so `rerender()` does not hand every `Box`, `Text` and `Transform` a new context value.
	private readonly accessibilityContextValue: {isScreenReaderEnabled: boolean};
	private readonly interactive: boolean;
	private readonly renderThrottleMs: number;
	private alternateScreen: boolean;

	// Ignore last render after unmounting a tree to prevent empty output before exit
	private isUnmounted: boolean;
	private isUnmounting: boolean;
	private lastOutput: string;
	private lastOutputToRender: string;
	private lastOutputHeight: number;
	private lastTerminalWidth: number;
	private lastTerminalHeight: number;
	private readonly container: FiberRoot;
	private readonly rootNode: dom.DOMElement;
	// Accumulated <Static> output. Only kept in debug mode, where every frame rewrites it, and on the alternate screen, where it has to be replayed on full clears because there is no scrollback to keep it in.
	private fullStaticOutput: string;
	// Whether any <Static> output has been written. The final unmount render is skipped once it has, since rendering again would duplicate <Static> children on exit (#397).
	private hasRenderedStaticOutput: boolean;
	private readonly exitPromise!: Promise<unknown>;
	private exitResult: unknown;
	private restoreConsole?: () => void;
	private readonly unsubscribeResize?: () => void;
	private readonly throttledOnRender?: DebouncedFunc<() => void>;
	private hasPendingThrottledRender = false;
	// Set when a commit asked for a paint that has not run yet. The paint waits until React has flushed the updates scheduled by that commit's layout effects, so the frame from before those updates is never written. It renders whatever the tree holds by then.
	private deferredRender?: 'throttled' | 'immediate';
	// Set while a frame is being written.
	private isPainting = false;
	private kittyProtocolEnabled = false;
	// The flags to push whenever raw mode is on: set up front in `enabled` mode and by a positive detection in `auto` mode.
	private kittyFlags: KittyFlagName[] | undefined;
	private pendingKittyFlags: KittyFlagName[] | undefined;
	private finishKittyDetection?: (isSupported: boolean) => void;
	private nextRenderCommit?: PromiseWithResolvers<void>;
	// Set while suspendTerminal() has handed the terminal to a child process.
	private isSuspended = false;
	// <Static> output collected at commit time and written with the next paint. While suspended, that paint is the redraw on resume.
	private pendingStaticOutput = '';
	// Time spent collecting `pendingStaticOutput`, reported with the frame that writes it.
	private pendingStaticRenderTime = 0;
	// Set for the redraw that ends a suspension.
	private isResumeRedraw = false;
	// Input pause/resume hooks registered by the App component, which owns raw
	// mode and bracketed paste state.
	private pauseInput?: () => void;
	private resumeInput?: () => void;

	/**
	Whether this instance is using concurrent rendering mode.
	*/
	readonly isConcurrent: boolean;

	resized = () => {
		const {columns: currentWidth, rows: currentHeight} = getWindowSize(
			this.options.stdout,
		);

		// We clear the screen when decreasing terminal width to prevent duplicate overlapping re-renders. Decreasing the height with a cursor shown also drops the frame rows below the cursor, so erase what is left and render the frame again.
		if (
			currentWidth < this.lastTerminalWidth ||
			(currentHeight < this.lastTerminalHeight &&
				this.log.getCursorPosition() !== undefined)
		) {
			this.log.clear();
			this.lastOutput = '';
			this.lastOutputToRender = '';
			this.lastOutputHeight = 0;
		}

		this.calculateLayout();
		dom.emitLayoutListeners(this.rootNode);
		this.onRender();

		this.lastTerminalWidth = currentWidth;
		this.lastTerminalHeight = currentHeight;
	};

	resolveExitPromise: (result?: unknown) => void = () => {};
	rejectExitPromise: (reason?: Error) => void = () => {};
	unsubscribeExit: () => void = () => {};
	disconnectFromDevTools: () => void = () => {};

	handleAppExit = (errorOrResult?: unknown): void => {
		if (this.isUnmounted || this.isUnmounting) {
			return;
		}

		if (isErrorInput(errorOrResult)) {
			this.unmount(errorOrResult);
			return;
		}

		this.exitResult = errorOrResult;
		this.unmount();
	};

	setCursorPositionFromHook = (position: CursorPosition | undefined): void => {
		// Only record it: `useCursor` clears and re-sets its position on every
		// commit, so the effective position is resolved once per frame in
		// `onRender`, where those intermediate values can't leak to
		// `onCursorUpdated`.
		this.hookCursorPosition = position;
	};

	registerCursorElement = (): (() => void) => {
		this.cursorElementCount++;

		let isRegistered = true;
		return () => {
			if (!isRegistered) {
				return;
			}

			isRegistered = false;
			this.cursorElementCount--;
		};
	};

	// Must be called from a layout effect, after the commit phase when
	// Cursor/useCursor register their existence/clean up for unmount
	assertSingleCursorMode = (): void => {
		if (this.cursorElementCount > 0 && this.hookCursorPosition !== undefined) {
			throw new Error(
				'Mixing cursor modes: `useCursor` and `<Cursor />` cannot control the cursor at the same time. Pass `undefined` to `setCursorPosition` while a `<Cursor />` is rendered.',
			);
		}
	};

	// Must stay referentially stable across `render()` calls: it feeds into App's
	// `setRawMode` identity, so a new function per `rerender()` would make every
	// `useInput`/`usePaste` re-run its raw-mode effect and reset the input parser,
	// dropping keys and pastes that were still in flight.
	handleKittyQueryResponse = (): void => {
		this.finishKittyDetection?.(true);
	};

	// Same stability requirement as `handleKittyQueryResponse`.
	handleInputReady = (): void => {
		if (!this.pendingKittyFlags) {
			this.enableKittyProtocol();
			return;
		}

		const flags = this.pendingKittyFlags;
		this.pendingKittyFlags = undefined;
		this.confirmKittySupport(flags);
	};

	// Same stability requirement as `handleKittyQueryResponse`. App calls this right before it turns raw mode off.
	disableKittyProtocol = (): void => {
		if (
			!this.kittyProtocolEnabled ||
			!getWritableStreamState(this.options.stdout).canWriteToStdout
		) {
			return;
		}

		this.writeBestEffort(this.options.stdout, '\u{1B}[<u');
		this.kittyProtocolEnabled = false;
	};

	restoreLastOutput = (): void => {
		// After clear(), the frame is off screen until the next render, so console output must not repaint it.
		// Before the first frame, while its paint is still pending, there is nothing to restore either.
		if (
			!this.interactive ||
			(this.lastOutputHeight === 0 && this.lastOutput !== '') ||
			(this.deferredRender !== undefined &&
				this.lastOutput === '' &&
				this.lastOutputToRender === '')
		) {
			return;
		}

		// Screen-reader frames bypass `log()`, so restore them the same way: write, then sync log-update, with no cursor hide or placement.
		if (this.isScreenReaderEnabled) {
			this.options.stdout.write(this.lastOutputToRender);
			this.log.setCursorPosition(undefined);
			this.log.sync(this.lastOutputToRender);
			return;
		}

		// Clear() resets log-update's cursor state, so replay the latest cursor intent
		// before restoring output after external stdout/stderr writes.
		this.log.setCursorPosition(this.cursorPosition);
		this.log(
			this.lastOutputToRender === ''
				? this.lastOutput + '\n'
				: this.lastOutputToRender,
		);
	};

	calculateLayout = () => {
		const {yogaNode} = this.rootNode;

		// Calling exit() from an effect unmounts synchronously, so React's teardown commit can land after the root Yoga node is freed. There is nothing left to lay out.
		if (!yogaNode) {
			return;
		}

		const terminalWidth = getWindowSize(this.options.stdout).columns;

		yogaNode.setWidth(terminalWidth);

		yogaNode.calculateLayout(undefined, undefined, Yoga.DIRECTION_LTR);
	};

	// Resets the accumulated static output when the <Static> identity changes so stale items from a previous instance are not replayed on future rewrites.
	handleStaticChange = (): void => {
		this.fullStaticOutput = '';
		this.hasRenderedStaticOutput = false;

		// Output that still waits for a paint goes with it. On the primary screen it stays and is written with the next paint, because those items belong in the scrollback.
		if (this.options.debug || this.alternateScreen) {
			this.pendingStaticOutput = '';
		}
	};

	// <Static> drops the children it just rendered right after the commit, so this is the only chance to capture them. Their output is kept for the next paint, which is the redraw on resume while suspended.
	onImmediateRender = (): void => {
		const shouldDefer = this.shouldDeferRender();
		if (shouldDefer || this.isSuspended) {
			this.collectStaticOutput();
		}

		if (shouldDefer) {
			this.requestRender('immediate');
			return;
		}

		this.onRender();
	};

	flushDeferredRender = (): void => {
		const kind = this.deferredRender;
		// A write or `clear()` from a layout effect cleanup arrives in the middle of a commit, and a `rerender()` from a stdout write arrives in the middle of a paint. The paint stays pending until both are done.
		if (
			kind === undefined ||
			this.rootNode.isCommitInProgress === true ||
			this.isPainting
		) {
			return;
		}

		this.deferredRender = undefined;
		this.runRender(kind);
	};

	onRender: () => void = () => {
		this.hasPendingThrottledRender = false;

		if (this.isUnmounted) {
			return;
		}

		// While suspended, the terminal belongs to a child process. Discard queued
		// renders; resume() forces a full redraw once Ink reclaims the terminal.
		// Resolve any awaited render commit so callers don't hang during suspension.
		if (this.isSuspended) {
			if (this.nextRenderCommit) {
				this.nextRenderCommit.resolve();
				this.nextRenderCommit = undefined;
			}

			return;
		}

		if (this.nextRenderCommit) {
			this.nextRenderCommit.resolve();
			this.nextRenderCommit = undefined;
		}

		// After clear(), the recorded frame is no longer on screen, so forget it and draw the next frame even when unchanged. Keep it while unmounting, so clear() followed by unmount() leaves the terminal clean.
		if (
			this.lastOutputHeight === 0 &&
			this.lastOutput !== '' &&
			!this.isUnmounting
		) {
			this.lastOutputToRender = '';
		}

		// `exit()` from an effect unmounts before `<Static>` has dropped the children it just rendered, so the final frame would write them a second time. Static changes that have not been rendered yet are still marked dirty.
		// The redraw on resume can find them in the tree too, when an effect of the commit that added them resumes. If they are not marked dirty they were already written or collected while suspended, and if they are, that commit is still running and renders them right after.
		const {pendingStaticOutput, isResumeRedraw} = this;
		this.pendingStaticOutput = '';
		this.isResumeRedraw = false;
		// With deferred paints, <Static> output is collected at commit time, so children still in the tree here were collected already.
		const isStaticOutputAlreadyWritten =
			isResumeRedraw ||
			((this.isUnmounting || this.usesDeferredPaint()) &&
				!this.rootNode.isStaticDirty);

		const startTime = performance.now();
		const {output, outputHeight, staticOutput, cursorPosition} = render(
			this.rootNode,
			this.isScreenReaderEnabled,
			!isStaticOutputAlreadyWritten,
		);

		this.componentCursorPosition = cursorPosition;
		const hasCursorChanged = this.updateCursorPosition();
		const {cursorPosition: framePosition} = this;

		// The time it took to collect the pending <Static> output belongs to the frame that writes it.
		const renderTime =
			performance.now() - startTime + this.pendingStaticRenderTime;
		this.pendingStaticRenderTime = 0;

		// A paint requested from inside this one, for example by a `rerender()` in a stdout write, waits until it is done.
		const wasPainting = this.isPainting;
		this.isPainting = true;
		try {
			this.renderFrame(
				output,
				outputHeight,
				pendingStaticOutput + staticOutput,
			);
			this.options.onRender?.({renderTime});
		} finally {
			this.isPainting = wasPainting;
		}

		// Fired once the frame is written, so an `unmount()` from the callback
		// cannot interleave with this frame's output. A render nested in this one
		// (a `rerender()` from `options.onRender` without deferred paints) that
		// moved the cursor has already reported the newer position, so skip the
		// superseded one instead of reporting the newer one twice.
		if (
			hasCursorChanged &&
			this.cursorPosition === framePosition &&
			!this.isUnmounting &&
			!this.isUnmounted
		) {
			this.options.onCursorUpdated?.(framePosition);
		}
	};

	constructor(options: Options) {
		autoBind(this);

		this.options = options;
		this.rootNode = dom.createNode('ink-root');
		this.rootNode.onComputeLayout = this.calculateLayout;

		this.isScreenReaderEnabled =
			options.isScreenReaderEnabled ??
			process.env['INK_SCREEN_READER'] === 'true';
		this.accessibilityContextValue = {
			isScreenReaderEnabled: this.isScreenReaderEnabled,
		};

		// CI detection takes precedence: even a TTY stdout in CI defaults to non-interactive.
		// Using Boolean(isTTY) (rather than an 'in' guard) correctly handles piped streams
		// where the property is absent (e.g. `node app.js | cat`).
		this.interactive = this.resolveInteractiveOption(options.interactive);

		this.alternateScreen = false;

		const isUnthrottled = options.debug || this.isScreenReaderEnabled;
		const maxFps = options.maxFps ?? 30;
		// Treat non-positive maxFps as an internal fallback case, not a supported
		// "disable throttling" mode. Keep animation scheduling on a normal cadence
		// so future changes don't accidentally reintroduce zero-delay loops.
		const renderThrottleMs =
			maxFps > 0 ? Math.max(1, Math.ceil(1000 / maxFps)) : 0;
		this.renderThrottleMs = isUnthrottled ? 0 : renderThrottleMs;

		if (isUnthrottled) {
			this.rootNode.onRender = () => {
				if (this.shouldDeferRender() || this.isSuspended) {
					this.collectStaticOutput();
				}

				this.requestRender('throttled');
			};

			this.throttledOnRender = undefined;
		} else {
			const throttled = throttle(this.onRender, renderThrottleMs, {
				leading: true,
				trailing: true,
			});
			this.rootNode.onRender = () => {
				this.hasPendingThrottledRender = true;
				if (this.shouldDeferRender() || this.isSuspended) {
					this.collectStaticOutput();
				}

				this.requestRender('throttled');
			};

			this.throttledOnRender = throttled;
		}

		this.rootNode.onImmediateRender = this.onImmediateRender;
		this.rootNode.onStaticChange = this.handleStaticChange;
		this.log = logUpdate.create(options.stdout, {
			incremental: options.incrementalRendering,
		});
		this.cursorPosition = undefined;
		this.throttledLog = isUnthrottled
			? this.log
			: throttle(
					(output: string) => {
						const shouldWrite = this.log.willRender(output);
						const shouldSync = this.shouldSync();
						if (shouldSync && shouldWrite) {
							this.options.stdout.write(bsu);
						}

						this.log(output);

						if (shouldSync && shouldWrite) {
							this.options.stdout.write(esu);
						}
					},
					undefined,
					{
						leading: true,
						trailing: true,
					},
				);

		// Ignore last render after unmounting a tree to prevent empty output before exit
		this.isUnmounted = false;
		this.isUnmounting = false;

		// Store concurrent mode setting
		this.isConcurrent = options.concurrent ?? false;

		// Store last output to only rerender when needed
		this.lastOutput = '';
		this.lastOutputToRender = '';
		this.lastOutputHeight = 0;
		const {columns, rows} = getWindowSize(this.options.stdout);
		this.lastTerminalWidth = columns;
		this.lastTerminalHeight = rows;

		this.fullStaticOutput = '';
		this.hasRenderedStaticOutput = false;

		// Use ConcurrentRoot for concurrent mode, LegacyRoot for legacy mode
		const rootTag = options.concurrent ? ConcurrentRoot : LegacyRoot;

		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
		this.container = reconciler.createContainer(
			this.rootNode,
			rootTag,
			null,
			false,
			null,
			'id',
			() => {},
			() => {},
			() => {},
			() => {},
			null,
		);

		// Unmount when process exits. The plain `exit` listener covers the case where another copy of `signal-exit` (for example v4 next to Ink's v3) replaced `process.emit` after Ink registered, which drops Ink's `signal-exit` handler from the chain. `unmount` is idempotent, so running from both is fine.
		this.unsubscribeExit = signalExit(this.unmount, {alwaysLast: false});
		mountedInstances.add(this);
		if (mountedInstances.size === 1) {
			process.on('exit', unmountMountedInstances);
		}

		this.setAlternateScreen(Boolean(options.alternateScreen));

		if (process.env['DEV'] === 'true') {
			reconciler.injectIntoDevTools();
			this.disconnectFromDevTools = connectToDevTools?.() ?? (() => {});
		}

		if (options.patchConsole) {
			this.patchConsole();
		}

		if (this.interactive) {
			options.stdout.on('resize', this.resized);

			this.unsubscribeResize = () => {
				options.stdout.off('resize', this.resized);
			};
		}

		this.initKittyKeyboard();

		this.exitPromise = new Promise((resolve, reject) => {
			this.resolveExitPromise = resolve;
			this.rejectExitPromise = reject;
		});
		// Prevent global unhandled-rejection crashes when app code exits with an
		// error but consumers never call waitUntilExit().

		void this.exitPromise.catch(noop);
	}

	// Debug mode keeps writing every commit as its own frame, which is what tests that read frames synchronously rely on.
	private usesDeferredPaint(): boolean {
		return this.interactive && !this.options.debug;
	}

	private shouldDeferRender(): boolean {
		return this.usesDeferredPaint() && !this.isUnmounting && !this.isSuspended;
	}

	// React can reveal <Static> children without marking them dirty (an <Activity> going visible), and their layout effect drops them before the paint. So every commit whose paint is deferred or held back by a suspension collects the visible rows.
	private collectStaticOutput(): void {
		const startTime = performance.now();
		this.pendingStaticOutput += renderStaticOutput(
			this.rootNode,
			this.isScreenReaderEnabled,
		);
		this.pendingStaticRenderTime += performance.now() - startTime;
	}

	private runRender(kind: 'throttled' | 'immediate'): void {
		if (kind === 'throttled' && this.throttledOnRender) {
			this.throttledOnRender();
			return;
		}

		this.onRender();
	}

	private requestRender(kind: 'throttled' | 'immediate'): void {
		if (!this.shouldDeferRender()) {
			this.runRender(kind);
			return;
		}

		const isScheduled = this.deferredRender !== undefined;
		if (kind === 'immediate' || !isScheduled) {
			this.deferredRender = kind;
		}

		if (isScheduled) {
			return;
		}

		// Paint in a microtask, after React has flushed the updates scheduled by this commit's layout effects. In legacy mode `render()` paints sooner, as soon as React returns to it.
		scheduleMicrotask(this.flushDeferredRender);
	}

	private renderFrame(
		output: string,
		outputHeight: number,
		staticOutput: string,
	): void {
		// If <Static> output isn't empty, it means new children have been added to it
		const hasStaticOutput = staticOutput !== '';

		if (this.options.debug) {
			if (hasStaticOutput) {
				this.fullStaticOutput += staticOutput;
				this.hasRenderedStaticOutput = true;
			}

			this.lastOutput = output;
			this.lastOutputToRender = output;
			this.lastOutputHeight = outputHeight;
			this.options.stdout.write(this.fullStaticOutput + output);
			return;
		}

		if (!this.interactive) {
			if (hasStaticOutput) {
				this.options.stdout.write(staticOutput);
			}

			this.lastOutput = output;
			this.lastOutputToRender = output + '\n';
			this.lastOutputHeight = outputHeight;
			return;
		}

		if (this.isScreenReaderEnabled) {
			const shouldSync = this.shouldSync();
			if (shouldSync) {
				this.options.stdout.write(bsu);
			}

			const {columns: terminalWidth, rows: viewportRows} = getWindowSize(
				this.options.stdout,
			);
			const wrappedOutput = wrapAnsi(output, terminalWidth, {
				trim: false,
				hard: true,
			});
			// End the frame with a newline like the interactive path does, so the cursor rests on its own row and the shell prompt or output written after exit starts there. Fullscreen frames keep the cursor on the last row.
			const isFullscreen =
				Boolean(this.options.stdout.isTTY) &&
				wrappedOutput.split('\n').length >= viewportRows;
			const outputToRender =
				isFullscreen || wrappedOutput === ''
					? wrappedOutput
					: wrappedOutput + '\n';

			// This writer skips a frame that has not changed, so a cut-off frame is drawn again here when the terminal gains rows.
			const previousViewportRows = this.lastTerminalHeight;
			this.lastTerminalHeight = viewportRows;
			const shouldRedrawCutOffFrame =
				viewportRows > previousViewportRows &&
				wasFrameCutOff({
					isAlternateScreen: this.alternateScreen,
					previousOutputHeight: this.lastOutputHeight,
					previousViewportRows,
				});

			if (
				!hasStaticOutput &&
				!shouldRedrawCutOffFrame &&
				outputToRender === this.lastOutputToRender
			) {
				if (shouldSync) {
					this.options.stdout.write(esu);
				}

				return;
			}

			// Erase the main output before writing new static output or replacing the frame.
			// Log-update tracks the actual rows, including frames restored after external writes.
			this.log.clear();
			// After erasing, the last output is gone, so reset its height until the new frame is written.
			this.lastOutputHeight = 0;
			if (hasStaticOutput) {
				// Record the history first: the write can replace <Static>, which clears it.
				if (this.alternateScreen) {
					this.fullStaticOutput += staticOutput;
				}

				this.options.stdout.write(staticOutput);
			}

			this.options.stdout.write(outputToRender);

			this.lastOutput = output;
			this.lastOutputToRender = outputToRender;
			this.lastOutputHeight =
				wrappedOutput === '' ? 0 : outputToRender.split('\n').length;
			// Screen-reader output uses its own cursor placement.
			this.log.setCursorPosition(undefined);
			this.log.sync(outputToRender);

			if (shouldSync) {
				this.options.stdout.write(esu);
			}

			return;
		}

		if (hasStaticOutput) {
			this.hasRenderedStaticOutput = true;

			if (this.alternateScreen) {
				this.fullStaticOutput += staticOutput;
			}
		}

		this.renderInteractiveFrame(
			output,
			outputHeight,
			hasStaticOutput ? staticOutput : '',
		);
	}

	private setAlternateScreen(isEnabled: boolean): void {
		this.alternateScreen = this.resolveAlternateScreenOption(
			isEnabled,
			this.interactive,
		);

		if (!this.alternateScreen) {
			return;
		}

		this.writeBestEffort(this.options.stdout, enterAlternativeScreenAtHome);
		this.writeBestEffort(this.options.stdout, hideCursorEscape);
	}

	// Called once per frame from `onRender`, after the commit has settled.
	private updateCursorPosition(): boolean {
		// Prefer the hook. Both being set in the same frame is reported by
		// `assertSingleCursorMode`.
		const position = this.hookCursorPosition ?? this.componentCursorPosition;
		if (!cursorPositionChanged(this.cursorPosition, position)) {
			return false;
		}

		this.cursorPosition = position ? {...position} : undefined;
		this.log.setCursorPosition(this.cursorPosition);
		return true;
	}

	private resolveInteractiveOption(interactive: boolean | undefined): boolean {
		return interactive ?? (!isInCi && Boolean(this.options.stdout.isTTY));
	}

	private resolveAlternateScreenOption(
		alternateScreen: boolean | undefined,
		isInteractive: boolean,
	): boolean {
		return (
			Boolean(alternateScreen) &&
			isInteractive &&
			Boolean(this.options.stdout.isTTY)
		);
	}

	private shouldSync(): boolean {
		return shouldSynchronize(this.options.stdout, this.interactive);
	}

	// Best-effort write: streams may already be destroyed during shutdown.
	private writeBestEffort(stream: OutputStream, data: string): void {
		try {
			stream.write(data);
		} catch {}
	}

	// Waits for the exit promise to settle, suppressing any rejection.
	// Errors are surfaced via waitUntilExit() instead.
	private async awaitExit(): Promise<void> {
		try {
			await this.exitPromise;
		} catch {}
	}

	private hasPendingConcurrentWork(): boolean {
		const concurrentContainer = this.container as {
			pendingLanes?: number;
			callbackNode?: unknown;
		};
		return (
			(concurrentContainer.pendingLanes ?? 0) !== 0 &&
			concurrentContainer.callbackNode !== undefined &&
			concurrentContainer.callbackNode !== null
		);
	}

	private async awaitNextRender(): Promise<void> {
		this.nextRenderCommit ??= Promise.withResolvers<void>();

		return this.nextRenderCommit.promise;
	}

	private renderInteractiveFrame(
		output: string,
		outputHeight: number,
		staticOutput: string,
	): void {
		const hasStaticOutput = staticOutput !== '';
		const isStdoutTty = Boolean(this.options.stdout.isTTY);

		// Detect fullscreen: output fills or exceeds terminal height.
		// Only apply when writing to a real TTY — piped output always gets trailing newlines.
		const viewportRows = isStdoutTty
			? getWindowSize(this.options.stdout).rows
			: 24;
		const isFullscreen = isStdoutTty && outputHeight >= viewportRows;
		const outputToRender = isFullscreen ? output : output + '\n';

		const previousViewportRows = this.lastTerminalHeight;
		const shouldClearTerminal = shouldClearTerminalForFrame({
			isStdoutTty,
			isAlternateScreen: this.alternateScreen,
			viewportRows,
			previousViewportRows,
			previousOutputHeight: this.lastOutputHeight,
			nextOutputHeight: outputHeight,
			isCursorShown: this.log.getCursorPosition() !== undefined,
			isUnmounting: this.isUnmounting,
		});
		this.lastTerminalHeight = viewportRows;

		if (
			!shouldClearTerminal &&
			!hasStaticOutput &&
			outputToRender === this.lastOutputToRender &&
			!this.log.isCursorDirty()
		) {
			return;
		}

		// Keep the committed cursor position when its component skips rendering.
		this.log.setCursorPosition(this.cursorPosition);

		if (shouldClearTerminal) {
			const shouldSync = this.shouldSync();
			if (shouldSync) {
				this.options.stdout.write(bsu);
			}

			// On the primary screen, erase only the previous frame. Everything above it, whether <Static> output, console writes or the shell's own history, is left where the terminal put it, so nothing needs to be replayed there. Replaying `fullStaticOutput` used to restore what `clearTerminal` wiped; with scrollback preserved it only stamps another copy of every <Static> line into history on each full clear. New <Static> output from this frame is still written once, ahead of the frame.
			if (this.alternateScreen) {
				// The alternate screen has no scrollback, so whatever the full clear erases or an overflowing frame pushed off the top is gone for good. Replay the accumulated static output, which already includes this frame's new items, ahead of the frame.
				this.options.stdout.write(
					homeAndEraseDown + this.fullStaticOutput + outputToRender,
				);
			} else if (this.lastOutputHeight >= viewportRows) {
				// The previous frame filled the viewport, so erasing the viewport erases exactly that frame. The absolute sequence also sidesteps the cursor-relative erase that Windows consoles desynchronize (#969).
				//
				// When the terminal just lost rows while a useCursor() position was active, the real cursor sat above the bottom of the output, so the terminal dropped the rows below it instead of scrolling and the absolute origin can land on rows above the frame that Ink does not own. Walk up from the committed cursor position to the frame's top row instead.
				let erasePrefix = homeAndEraseDown;
				const previousCursor = this.log.getCursorPosition();
				if (
					!isWindowsConsole &&
					previousCursor &&
					viewportRows < previousViewportRows
				) {
					erasePrefix = buildEraseFromCursor(
						this.lastOutputToRender.split('\n').length - 1,
						previousCursor,
						previousViewportRows,
						viewportRows,
					);
				}

				this.options.stdout.write(erasePrefix + staticOutput + outputToRender);
			} else {
				// The previous frame only covers the bottom of the viewport. Erase those rows relative to the cursor and let the new frame scroll whatever sits above them into scrollback naturally.
				this.log.clear();
				this.options.stdout.write(staticOutput + outputToRender);
			}

			this.lastOutput = output;
			this.lastOutputToRender = outputToRender;
			this.lastOutputHeight = outputHeight;
			this.log.sync(outputToRender);

			if (shouldSync) {
				this.options.stdout.write(esu);
			}

			return;
		}

		// To ensure static output is cleanly rendered before main output, clear main output first
		if (hasStaticOutput) {
			const shouldSync = this.shouldSync();
			if (shouldSync) {
				this.options.stdout.write(bsu);
			}

			this.log.clear();
			this.options.stdout.write(staticOutput);
			this.log(outputToRender);

			if (shouldSync) {
				this.options.stdout.write(esu);
			}
		} else {
			// ThrottledLog manages its own bsu/esu at actual write time
			this.throttledLog(outputToRender);
		}

		this.lastOutput = output;
		this.lastOutputToRender = outputToRender;
		this.lastOutputHeight = outputHeight;
	}

	private initKittyKeyboard(): void {
		// Protocol is opt-in: if kittyKeyboard is not specified, do nothing
		if (!this.options.kittyKeyboard) {
			return;
		}

		const options = this.options.kittyKeyboard;
		const mode = options.mode ?? 'auto';

		if (mode === 'disabled') {
			return;
		}

		const flags: KittyFlagName[] = options.flags ?? ['disambiguateEscapeCodes'];

		// 'enabled' force-enables the protocol as long as both streams are TTYs,
		// regardless of the interactive setting (e.g. even in CI).
		// The flags are pushed once raw mode is on: in a cooked tty nothing reads the key sequences, and Ctrl+C sent as one never raises `SIGINT`.
		if (mode === 'enabled') {
			if (isTty(this.options.stdin) && this.options.stdout.isTTY) {
				this.kittyFlags = flags;
			}

			return;
		}

		// Auto mode: require interactive + TTY
		if (
			!this.interactive ||
			!isTty(this.options.stdin) ||
			!this.options.stdout.isTTY
		) {
			return;
		}

		// Auto mode: query the terminal for kitty keyboard protocol support.
		// The CSI ? u query is safe to send to any terminal — unsupporting
		// terminals simply won't respond, and the 200ms timeout handles that.
		// This avoids maintaining a hardcoded whitelist of terminal names.
		// The query waits until an input hook enables raw mode: in a cooked tty the terminal echoes the reply, and with no input listener it is left for the shell.
		this.pendingKittyFlags = flags;
	}

	private confirmKittySupport(flags: KittyFlagName[]): void {
		// Consume responses through App's normal input pipeline so user input is never read twice.
		const finish = (isSupported: boolean): void => {
			this.finishKittyDetection = undefined;
			clearTimeout(timer);
			if (!isSupported || this.isUnmounted) {
				return;
			}

			// A response is only read while raw mode is on, so the flags can be pushed right away.
			this.kittyFlags = flags;
			this.enableKittyProtocol();
		};

		// Register before writing the query so immediate responses are not missed.
		const timer = setTimeout(() => {
			finish(false);
		}, 200);
		this.finishKittyDetection = finish;
		this.options.stdout.write('\u{1B}[?u');
	}

	// Only called while raw mode is on. `disableKittyProtocol` pops the flags before raw mode goes off.
	private enableKittyProtocol(): void {
		if (
			!this.kittyFlags ||
			this.kittyProtocolEnabled ||
			this.isUnmounted ||
			!getWritableStreamState(this.options.stdout).canWriteToStdout
		) {
			return;
		}

		// Best effort, like the pop. The flags only count as pushed once the write went through, so a failed push is never popped.
		try {
			this.options.stdout.write(`\u{1B}[>${resolveFlags(this.kittyFlags)}u`);
			this.kittyProtocolEnabled = true;
		} catch {}
	}

	private beginSuspend(): void {
		if (!this.interactive) {
			return;
		}

		if (this.isSuspended) {
			throw new Error(
				'The terminal is already suspended. Resume the current suspension before suspending again.',
			);
		}

		// Nothing is handed over once unmount has started, so don't mark the terminal as suspended: unmount skips its terminal cleanup while suspended.
		if (this.isUnmounted || this.isUnmounting) {
			return;
		}

		this.finishKittyDetection?.(false);
		this.flushDeferredRender();
		this.isSuspended = true;

		try {
			const {stdout} = this.options;
			const {canWriteToStdout} = getWritableStreamState(stdout);

			// Flush any pending render/log so the child starts from a settled screen.
			settleThrottle(this.throttledOnRender, canWriteToStdout);
			settleThrottle(this.throttledLog, canWriteToStdout);

			if (canWriteToStdout) {
				// Erase Ink's current frame, then show the cursor and re-arm the hide.
				// The forced redraw on resume hides the cursor again.
				this.log.clear();
				this.log.done();

				if (this.kittyProtocolEnabled) {
					this.writeBestEffort(this.options.stdout, '\u{1B}[<u');
					this.kittyProtocolEnabled = false;
				}

				if (this.alternateScreen) {
					this.writeBestEffort(
						this.options.stdout,
						ansiEscapes.exitAlternativeScreen,
					);
				}
			}

			// Hand input back to the terminal (raw mode off, bracketed paste off).
			this.pauseInput?.();
		} catch (error) {
			// If handing over the terminal fails partway, don't strand the app in a
			// suspended state with no way back. Best-effort reclaim input, clear the
			// flag, and rethrow so the caller sees the failure.
			this.isSuspended = false;

			try {
				this.resumeInput?.();
			} catch {}

			throw error;
		}
	}

	private async endSuspend(): Promise<void> {
		if (!this.isSuspended) {
			return;
		}

		this.isSuspended = false;

		if (!this.interactive || this.isUnmounted || this.isUnmounting) {
			return;
		}

		const {stdout} = this.options;
		const {canWriteToStdout} = getWritableStreamState(stdout);

		if (canWriteToStdout && this.alternateScreen) {
			// Re-entering the alternate screen gives an empty buffer with no scrollback behind it, and the forced redraw below only carries new <Static> items. Replay the accumulated static output ahead of it, as the full-clear path does, so the rows the child process's turn erased come back. The debug redraw writes fullStaticOutput itself, so skip the replay there.
			this.writeBestEffort(
				this.options.stdout,
				enterAlternativeScreenAtHome +
					(this.options.debug ? '' : this.fullStaticOutput),
			);
		}

		// Reclaim input only while the app still owns the terminal. After unmount, App cleanup has already restored raw mode, so resuming must not re-enable it. If raw mode comes back on, `handleInputReady` pushes the kitty keyboard protocol again. That has to follow the alternate screen switch, because each screen has its own keyboard mode stack.
		this.resumeInput?.();

		// Force a full redraw instead of diffing against the stale pre-suspension
		// frame, which the child process may have overwritten. A redraw failure here
		// is best-effort: it must not mask a callback error propagating through the
		// caller's finally block.
		this.lastOutput = '';
		this.lastOutputToRender = '';
		this.lastOutputHeight = 0;
		this.log.reset();

		try {
			this.calculateLayout();
			this.isResumeRedraw = true;
			this.onRender();
			await this.waitUntilRenderFlush();
		} catch {}
	}

	render(node: ReactNode): void {
		// Mounting a tree into an unmounted instance would run effects (such as enabling raw mode) that `unmount()` can no longer clean up.
		if (this.isUnmounted || this.isUnmounting) {
			return;
		}

		const tree = (
			<AccessibilityContext value={this.accessibilityContextValue}>
				<App
					stdin={this.options.stdin}
					stdout={this.options.stdout}
					stderr={this.options.stderr}
					exitOnCtrlC={this.options.exitOnCtrlC}
					interactive={this.interactive}
					renderThrottleMs={this.renderThrottleMs}
					writeToStdout={this.writeToStdout}
					writeToStderr={this.writeToStderr}
					setCursorPosition={this.setCursorPositionFromHook}
					registerCursorElement={this.registerCursorElement}
					assertSingleCursorMode={this.assertSingleCursorMode}
					onExit={this.handleAppExit}
					onWaitUntilRenderFlush={this.waitUntilRenderFlush}
					onSuspendTerminal={this.suspendTerminal}
					onRegisterInputControl={this.registerInputControl}
					onKittyQueryResponse={this.handleKittyQueryResponse}
					onInputReady={this.handleInputReady}
					onRawModeDisable={this.disableKittyProtocol}
				>
					<RootNodeContext value={this.rootNode}>{node}</RootNodeContext>
				</App>
			</AccessibilityContext>
		);

		if (this.options.concurrent) {
			// Concurrent mode: use updateContainer (async scheduling)
			reconciler.updateContainer(tree, this.container, null, noop);
		} else {
			// Legacy mode: use updateContainerSync + flushSyncWork (sync)
			try {
				reconciler.updateContainerSync(tree, this.container, null, noop);
				reconciler.flushSyncWork();
			} finally {
				// Paint now, so the frame is on stdout when `render()` returns.
				this.flushDeferredRender();
			}
		}
	}

	writeToStdout(data: string): void {
		if (
			this.isUnmounted ||
			// While suspended, the terminal belongs to a child process. Don't erase or
			// repaint Ink's frame around console output; the forced redraw on resume
			// restores the screen.
			this.isSuspended
		) {
			return;
		}

		if (this.options.debug) {
			this.options.stdout.write(data + this.fullStaticOutput + this.lastOutput);
			return;
		}

		if (!this.interactive) {
			this.options.stdout.write(data);
			return;
		}

		this.flushDeferredRender();

		const shouldSync = this.shouldSync();
		if (shouldSync) {
			this.options.stdout.write(bsu);
		}

		this.log.clear();
		this.options.stdout.write(data);
		this.restoreLastOutput();

		if (shouldSync) {
			this.options.stdout.write(esu);
		}
	}

	writeToStderr(data: string): void {
		if (
			this.isUnmounted ||
			// See writeToStdout: stay off the terminal while suspended.
			this.isSuspended
		) {
			return;
		}

		if (this.options.debug) {
			this.options.stderr.write(data);
			this.options.stdout.write(this.fullStaticOutput + this.lastOutput);
			return;
		}

		if (!this.interactive) {
			this.options.stderr.write(data);
			return;
		}

		this.flushDeferredRender();

		const shouldSync = this.shouldSync();
		if (shouldSync) {
			this.options.stdout.write(bsu);
		}

		this.log.clear();
		this.options.stderr.write(data);
		this.restoreLastOutput();

		if (shouldSync) {
			this.options.stdout.write(esu);
		}
	}

	// eslint-disable-next-line @typescript-eslint/no-restricted-types
	unmount(error?: Error | number | null): void {
		if (this.isUnmounted || this.isUnmounting) {
			return;
		}

		this.isUnmounting = true;

		instancesAwaitingExit.delete(this);
		if (instancesAwaitingExit.size === 0) {
			process.off('beforeExit', unmountInstancesAwaitingExit);
		}

		const {stdout} = this.options;
		const {canWriteToStdout} = getWritableStreamState(stdout);

		// Clear any pending throttled render timer on unmount. When stdout is writable,
		// flush so the final frame is emitted; otherwise cancel to avoid delayed callbacks.
		// A deferred paint means the final frame below renders the same tree, so drop the trailing throttled call instead of painting it too.
		settleThrottle(
			this.throttledOnRender,
			canWriteToStdout && this.deferredRender === undefined,
		);

		if (canWriteToStdout) {
			// If throttling is enabled and there is already a pending render, flushing above
			// is sufficient. Also avoid calling onRender() again when static output already
			// exists, as that can duplicate <Static> children output on exit (see issue #397).
			// A deferred paint that has not run yet is replaced by the final frame, so the tree is rendered once.
			const shouldRenderFinalFrame =
				!this.throttledOnRender ||
				this.deferredRender !== undefined ||
				(!this.hasPendingThrottledRender && !this.hasRenderedStaticOutput);

			if (shouldRenderFinalFrame) {
				this.calculateLayout();
				this.onRender();
			}
		}

		// Mark as unmounted after the final render but before stdout writes
		// that could re-enter exit() via synchronous write callbacks.
		this.isUnmounted = true;

		this.unsubscribeExit();
		mountedInstances.delete(this);
		if (mountedInstances.size === 0) {
			process.off('exit', unmountMountedInstances);
		}

		// Flush any pending throttled log writes if possible, otherwise cancel to
		// prevent delayed callbacks from writing to a closed stream.
		settleThrottle(this.throttledLog, canWriteToStdout);
		if (typeof this.restoreConsole === 'function') {
			// Once unmount starts, Ink stops trying to manage teardown-time
			// console output. Restoring the native console before React cleanup keeps
			// unmount behavior simple and avoids special-case handling for custom
			// streams, fullscreen frames, and alternate-screen teardown.
			this.restoreConsole();
		}

		const finishUnmount = (): void => {
			if (typeof this.unsubscribeResize === 'function') {
				this.unsubscribeResize();
			}

			// Cancel any in-progress auto-detection before checking protocol state
			this.finishKittyDetection?.(false);

			if (canWriteToStdout) {
				if (this.kittyProtocolEnabled) {
					this.writeBestEffort(this.options.stdout, '\u{1B}[<u');
					this.kittyProtocolEnabled = false;
				}

				// While suspended, the frame is already erased, the cursor is shown and the alternate screen is exited. The terminal belongs to the child process, so leave it alone.
				if (this.interactive && !this.options.debug && !this.isSuspended) {
					this.log.done();
				}

				// Alternate-screen content is disposable by design. We intentionally
				// leave it active until React cleanup finishes, then restore the
				// primary buffer without replaying prior frames, hook writes, or
				// diagnostics onto it. Trying to preserve teardown output across the
				// buffer switch adds fragile lifecycle-specific behavior, so Ink keeps
				// alternate-screen teardown intentionally simple and best-effort.
				if (this.alternateScreen) {
					if (!this.isSuspended) {
						this.writeBestEffort(
							this.options.stdout,
							ansiEscapes.exitAlternativeScreen,
						);
						this.writeBestEffort(this.options.stdout, showCursorEscape);
					}

					this.alternateScreen = false;
				}

				if (!this.interactive) {
					// Non-interactive environments don't handle erasing ansi escapes well.
					// In debug mode, each render already writes to stdout, so only a trailing
					// newline is needed. In non-debug mode, write the last frame now (it was
					// deferred during rendering).
					this.options.stdout.write(
						this.options.debug ? '\n' : this.lastOutput + '\n',
					);
				}
			}

			this.kittyProtocolEnabled = false;

			instances.delete(this.options.stdout);
			this.disconnectFromDevTools();

			// By the time this runs, React has torn down the tree and freed the child Yoga nodes, but the root node is Ink's own. Free it and drop the reference so any late access is a no-op rather than a use-after-free, as `freeYogaSubtree` does.
			this.rootNode.yogaNode?.free();
			this.rootNode.yogaNode = undefined;

			// Ensure all queued writes have been processed before resolving the
			// exit promise. Queue an empty write as a barrier — its callback fires
			// only after all prior writes complete.
			//
			// When called from signal-exit during process shutdown (error is a
			// number or null rather than undefined/Error), resolve synchronously
			// because the event loop is draining and async callbacks won't fire.
			const {exitResult} = this;

			const resolveOrReject = () => {
				if (isErrorInput(error)) {
					this.rejectExitPromise(error);
				} else {
					this.resolveExitPromise(exitResult);
				}
			};

			const isProcessExiting = error !== undefined && !isErrorInput(error);

			if (isProcessExiting) {
				resolveOrReject();
			} else if (canWriteToStdout) {
				this.options.stdout.write('', resolveOrReject);
			} else {
				setImmediate(resolveOrReject);
			}
		};

		const concurrentReconciler = reconciler as {
			flushPassiveEffects?: () => boolean;
		};

		if (this.options.concurrent) {
			reconciler.updateContainerSync(null, this.container, null, noop);
			reconciler.flushSyncWork();
			concurrentReconciler.flushPassiveEffects?.();
			finishUnmount();
		} else {
			// Legacy mode: use updateContainerSync + flushSyncWork (sync)
			reconciler.updateContainerSync(null, this.container, null, noop);
			reconciler.flushSyncWork();
			finishUnmount();
		}
	}

	async waitUntilExit(): Promise<unknown> {
		if (!this.isUnmounting && !instancesAwaitingExit.has(this)) {
			instancesAwaitingExit.set(this, false);
			if (instancesAwaitingExit.size === 1) {
				process.on('beforeExit', unmountInstancesAwaitingExit);
			}

			queueMicrotask(() => {
				if (instancesAwaitingExit.has(this)) {
					instancesAwaitingExit.set(this, true);
				}
			});
		}

		return this.exitPromise;
	}

	async waitUntilRenderFlush(): Promise<void> {
		if (this.isUnmounted || this.isUnmounting) {
			await this.awaitExit();
			return;
		}

		// Yield to the macrotask queue so that React's scheduler has a chance to
		// fire passive effects and process any work they enqueued.
		await yieldImmediate();

		if (this.isUnmounted || this.isUnmounting) {
			await this.awaitExit();
			return;
		}

		// In concurrent mode, React's scheduler may still be mid-render after
		// the yield. Wait for the next render commit instead of polling.
		if (this.isConcurrent && this.hasPendingConcurrentWork()) {
			await Promise.race([this.awaitNextRender(), this.awaitExit()]);

			if (this.isUnmounted || this.isUnmounting) {
				this.nextRenderCommit = undefined;
				await this.awaitExit();
				return;
			}
		}

		reconciler.flushSyncWork();

		const {stdout} = this.options;
		const {canWriteToStdout} = getWritableStreamState(stdout);

		// Flush pending throttled render/log timers so their output is included in this wait.
		settleThrottle(this.throttledOnRender, canWriteToStdout);
		settleThrottle(this.throttledLog, canWriteToStdout);

		if (canWriteToStdout) {
			await new Promise<void>(resolve => {
				this.options.stdout.write('', () => {
					resolve();
				});
			});
			return;
		}

		await yieldImmediate();
	}

	clear(): void {
		if (!this.interactive || this.options.debug) {
			return;
		}

		this.flushDeferredRender();
		this.log.clear();
		// Keep lastOutput so that unmount's final onRender sees it as unchanged, but no rows remain on screen.
		this.lastOutputHeight = 0;
	}

	patchConsole(): void {
		if (this.options.debug) {
			return;
		}

		this.restoreConsole = patchConsole((stream, data) => {
			if (stream === 'stdout') {
				this.writeToStdout(data);
			} else if (stream === 'stderr') {
				const isReactMessage = data.startsWith('The above error occurred');

				if (!isReactMessage) {
					this.writeToStderr(data);
				}
			}
		});
	}

	registerInputControl(pauseInput: () => void, resumeInput: () => void): void {
		this.pauseInput = pauseInput;
		this.resumeInput = resumeInput;
	}

	async suspendTerminal(callback: () => void | Promise<void>): Promise<void>;
	async suspendTerminal(): Promise<TerminalSuspension>;
	async suspendTerminal(
		callback?: () => void | Promise<void>,
	): Promise<void | TerminalSuspension> {
		this.beginSuspend();

		if (callback) {
			try {
				await callback();
			} finally {
				await this.endSuspend();
			}

			return undefined;
		}

		let isResumed = false;
		const resume = async (): Promise<void> => {
			if (isResumed) {
				return;
			}

			isResumed = true;
			await this.endSuspend();
		};

		return {resume, [Symbol.asyncDispose]: resume};
	}
}

/**
 * Per-subagent silence watchdog state machine.
 *
 * One independent state exists for every local child activation (keyed by the
 * durable child session id). The machine is deliberately free of cordis and of
 * DSH imports: the plugin entry supplies timers, logging, and the parent
 * notification callback, which keeps the transitions unit-testable.
 *
 * States:
 *
 *   counting        a timer is armed for `timeoutMs`
 *   waiting_parent  the timer expired and the parent was (or was about to be)
 *                   notified; no timer is armed until the parent contacts the
 *                   child again
 *
 * Events:
 *   - `observe()`          a local subagent activation was published (new timer)
 *   - `messageInserted()`  an Agent inbox received a message (a child->parent
 *                          reply or a parent->child continuation resets the timer)
 *   - `end()`              the activation settled
 *   - `agentDisposed()`    a child or its parent left the live Agent registry
 */

/** Default silence allowance before notifying the parent. */
export const DEFAULT_TIMEOUT_MS = 120_000;

/** Node's largest supported setTimeout delay. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Whether a value is a positive safe integer usable as a timer delay. */
function isPositiveInteger(value) {
	return Number.isSafeInteger(value) && value > 0;
}

export class AgentWatchdog {
	/**
	 * @param {object} options
	 * @param {number} [options.timeoutMs] silence allowance per timer.
	 * @param {(state: object) => unknown} [options.onTimeout] notify the parent.
	 * @param {() => number} [options.now] clock, injectable for tests.
	 * @param {(callback: () => void, delay: number) => unknown} [options.setTimer]
	 * @param {(handle: unknown) => void} [options.clearTimer]
	 * @param {{warn: Function, info?: Function}} [options.log] diagnostic logger.
	 */
	constructor(options = {}) {
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (!isPositiveInteger(timeoutMs) || timeoutMs > MAX_TIMER_DELAY_MS) {
			throw new RangeError(`agent-watchdog: timeoutMs must be a positive integer up to ${MAX_TIMER_DELAY_MS}`);
		}
		this.timeoutMs = timeoutMs;
		this.onTimeout = options.onTimeout;
		this.now = options.now ?? Date.now;
		this.setTimer = options.setTimer ?? setTimeout;
		this.clearTimer = options.clearTimer ?? clearTimeout;
		this.log = options.log;
		/** @type {Map<string, object>} */
		this.states = new Map();
		this.closed = false;
	}

	/**
	 * Begin (or restart) the timer for one local child activation.
	 *
	 * A start event for an already-known child represents a resumed activation,
	 * so it replaces the run identity and restarts the countdown. A cold resume
	 * also delivers the parent's message afterwards, which restarts it again.
	 *
	 * @param {object} input
	 * @param {string} input.childId durable child session id.
	 * @param {string} input.parentId durable direct-parent session id.
	 * @param {string} [input.runId] lifecycle run identity when known.
	 * @param {unknown} [input.child] exact live child Agent, when known.
	 */
	observe({ childId, parentId, runId, child }) {
		if (this.closed) return;
		const existing = this.states.get(childId);
		if (existing !== undefined && existing.parentId !== parentId) {
			// A reparented id is not a relationship this watchdog can reason about.
			this.remove(existing);
		}
		let state = this.states.get(childId);
		if (state === undefined) {
			state = {
				childId,
				parentId,
				runId,
				child,
				phase: 'counting',
				timer: undefined,
				deadline: undefined,
				notifiedAt: undefined,
			};
			this.states.set(childId, state);
		} else {
			state.parentId = parentId;
			state.runId = runId;
			state.child = child;
		}
		this.arm(state);
		this.log?.info?.(`agent-watchdog: watching child ${childId} of parent ${parentId}`);
	}

	/**
	 * Stop watching a settled child activation.
	 * @param {object} input
	 * @param {string} input.childId durable child session id.
	 * @param {string} [input.runId] settled run identity; a mismatched newer run stays watched.
	 */
	end({ childId, runId }) {
		const state = this.states.get(childId);
		if (state === undefined) return;
		if (state.runId !== undefined && runId !== undefined && state.runId !== runId) return;
		this.remove(state);
		this.log?.info?.(`agent-watchdog: child ${childId} settled; timer cleared`);
	}

	/**
	 * Apply one inbox insertion to the state machine.
	 *
	 * A message from the direct parent to this child resets the countdown (this
	 * is the "parent contacted the child" edge, including a cold resume). A
	 * message from the child to its direct parent also resets it: that is a
	 * reply, so the child is not silent. A settlement notice clears the timer at
	 * the same boundary as `end()`. Messages from any other sender, watchdog
	 * notices, and unrelated traffic do not touch the state.
	 *
	 * @param {object} input
	 * @param {string} input.agentId recipient session id.
	 * @param {{source?: object}} input.message received user message.
	 */
	messageInserted({ agentId, message }) {
		if (this.closed) return;
		const source = message?.source;
		if (source === null || typeof source !== 'object') return;
		const kind = source.kind;

		if (kind === 'subagent-settled') {
			const settled = this.states.get(source.senderSessionId);
			if (settled !== undefined && settled.parentId === agentId) this.remove(settled);
			return;
		}
		if (kind !== 'agent-message') return;
		const sender = source.senderSessionId;
		if (typeof sender !== 'string' || sender === '') return;

		// Parent -> this child: the timer restarts from the new contact.
		const target = this.states.get(agentId);
		if (target !== undefined && target.parentId === sender) {
			this.arm(target);
			this.log?.info?.(`agent-watchdog: parent ${sender} contacted child ${agentId}; timer reset`);
			return;
		}

		// This child -> its parent: a reply also restarts the timer.
		const replier = this.states.get(sender);
		if (replier !== undefined && replier.parentId === agentId) {
			this.arm(replier);
			this.log?.info?.(`agent-watchdog: child ${sender} replied to parent ${agentId}; timer reset`);
		}
	}

	/**
	 * Release states whose child or parent just left the live registry.
	 * @param {string} agentId departed agent/session id.
	 */
	agentDisposed(agentId) {
		const child = this.states.get(agentId);
		if (child !== undefined) this.remove(child);
		for (const state of [...this.states.values()]) {
			if (state.parentId === agentId) this.remove(state);
		}
	}

	/** Current state for one child, for the async notification's stale-read guard. */
	currentState(childId) {
		return this.states.get(childId);
	}

	/** Current phase for one child, or undefined when it is not watched. */
	phaseOf(childId) {
		return this.states.get(childId)?.phase;
	}

	/**
	 * Remove one state only if it is still the current one. Used by an async
	 * notification after it discovers that its parent or child disappeared.
	 * @param {string} childId
	 * @param {object} state expected state object.
	 */
	removeIfCurrent(childId, state) {
		if (this.states.get(childId) === state) this.remove(state);
	}

	/** Clear every timer and state; the plugin fiber is unloading. */
	dispose() {
		this.closed = true;
		for (const state of [...this.states.values()]) {
			if (state.timer !== undefined) this.clearTimer(state.timer);
			state.timer = undefined;
		}
		this.states.clear();
	}

	/** Arm a fresh countdown for one state. */
	arm(state) {
		if (state.timer !== undefined) this.clearTimer(state.timer);
		state.phase = 'counting';
		state.notifiedAt = undefined;
		state.deadline = this.now() + this.timeoutMs;
		const handle = this.setTimer(() => {
			this.expire(state);
		}, this.timeoutMs);
		// Do not keep a process alive for a timer nobody can observe.
		if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref();
		state.timer = handle;
	}

	/** Transition counting -> waiting_parent exactly once per armed timer. */
	expire(state) {
		if (this.closed || this.states.get(state.childId) !== state) return;
		if (state.phase !== 'counting') return;
		state.timer = undefined;
		state.phase = 'waiting_parent';
		state.deadline = undefined;
		state.notifiedAt = this.now();
		if (this.onTimeout === undefined) return;
		try {
			const result = this.onTimeout(state);
			if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
				result.catch((error) => {
					this.log?.warn?.(`agent-watchdog: timeout notification for child ${state.childId} rejected: ${error instanceof Error ? error.message : String(error)}`);
				});
			}
		} catch (error) {
			this.log?.warn?.(`agent-watchdog: timeout notification for child ${state.childId} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Clear a state's timer and forget it. */
	remove(state) {
		if (state.timer !== undefined) this.clearTimer(state.timer);
		state.timer = undefined;
		if (this.states.get(state.childId) === state) this.states.delete(state.childId);
	}
}

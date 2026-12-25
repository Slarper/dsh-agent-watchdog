/**
 * Pure state-machine tests: no cordis, no DSH, no wall-clock waits.
 *
 *   node --test test/watchdog.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentWatchdog, DEFAULT_TIMEOUT_MS, MAX_TIMER_DELAY_MS } from '../lib/watchdog.js';

/** Manual clock and timer heap, so the 120-second contract runs instantly. */
function createClock() {
	let now = 0;
	let nextId = 0;
	const timers = new Map();
	return {
		now: () => now,
		setTimer(callback, delay) {
			const id = (nextId += 1);
			timers.set(id, { callback, at: now + delay });
			return { id, unref() {} };
		},
		clearTimer(handle) {
			timers.delete(handle.id);
		},
		pending() {
			return timers.size;
		},
		advance(ms) {
			const target = now + ms;
			for (;;) {
				let due;
				for (const timer of timers.values()) {
					if (timer.at > target) continue;
					if (due === undefined || timer.at < due.at) due = timer;
				}
				if (due === undefined) break;
				for (const [id, timer] of timers) {
					if (timer === due) timers.delete(id);
				}
				now = due.at;
				due.callback();
			}
			now = target;
		},
	};
}

function setup({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
	const clock = createClock();
	const notices = [];
	const watchdog = new AgentWatchdog({
		timeoutMs,
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		onTimeout: (state) => {
			notices.push({ childId: state.childId, parentId: state.parentId, notifiedAt: state.notifiedAt });
		},
	});
	return { clock, notices, watchdog };
}

const parent = 'parent-1';
const child = 'child-1';
const agentMessage = (senderSessionId) => ({
	source: { kind: 'agent-message', form: 'relay', senderSessionId },
});

test('default timeout is 120 seconds and a silent child notifies the parent exactly once', () => {
	const { clock, notices, watchdog } = setup();
	assert.equal(watchdog.timeoutMs, DEFAULT_TIMEOUT_MS);
	assert.equal(DEFAULT_TIMEOUT_MS, 120_000);
	watchdog.observe({ childId: child, parentId: parent, runId: 'run-1' });
	assert.equal(watchdog.phaseOf(child), 'counting');

	clock.advance(119_999);
	assert.equal(notices.length, 0);

	clock.advance(1);
	assert.equal(notices.length, 1);
	assert.deepEqual(notices[0], { childId: child, parentId: parent, notifiedAt: 120_000 });
	assert.equal(watchdog.phaseOf(child), 'waiting_parent');
	assert.equal(clock.pending(), 0, 'no timer is armed while waiting_parent');

	clock.advance(10 * 120_000);
	assert.equal(notices.length, 1, 'waiting_parent never repeats on its own');
});

test('a parent -> child message resets the countdown and re-arms a second cycle', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent });

	clock.advance(100);
	assert.equal(notices.length, 1);
	assert.equal(watchdog.phaseOf(child), 'waiting_parent');

	watchdog.messageInserted({ agentId: child, message: agentMessage(parent) });
	assert.equal(watchdog.phaseOf(child), 'counting');
	assert.equal(clock.pending(), 1);

	clock.advance(99);
	assert.equal(notices.length, 1);
	clock.advance(1);
	assert.equal(notices.length, 2, 'the second cycle notifies after the fresh 100 ms');
	assert.equal(notices[1].notifiedAt, 200);
});

test('a child -> parent reply resets the countdown', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent });

	clock.advance(70);
	watchdog.messageInserted({ agentId: parent, message: agentMessage(child) });
	assert.equal(watchdog.phaseOf(child), 'counting');

	clock.advance(99);
	assert.equal(notices.length, 0, 'the reply restarted the whole allowance');
	clock.advance(1);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].notifiedAt, 170);
});

test('unrelated senders and watchdog notices never reset a watched child', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent });
	clock.advance(100);
	assert.equal(notices.length, 1);

	// Another agent, the wrong direction, an unknown source, and our own notice.
	watchdog.messageInserted({ agentId: child, message: agentMessage('someone-else') });
	watchdog.messageInserted({ agentId: 'someone-else', message: agentMessage(parent) });
	watchdog.messageInserted({ agentId: child, message: { source: { kind: 'user' } } });
	watchdog.messageInserted({
		agentId: child,
		message: {
			source: {
				kind: 'agent-watchdog',
				form: 'notice',
				summary: 'watchdog: quiet',
				childSessionId: child,
				parentSessionId: parent,
			},
		},
	});
	assert.equal(watchdog.phaseOf(child), 'waiting_parent');
	assert.equal(clock.pending(), 0);
	clock.advance(1000);
	assert.equal(notices.length, 1);
});

test('a settlement notice clears the timer before end() arrives', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent });
	watchdog.messageInserted({
		agentId: parent,
		message: { source: { kind: 'subagent-settled', form: 'notice', senderSessionId: child, summary: 'settled' } },
	});
	assert.equal(watchdog.phaseOf(child), undefined);
	assert.equal(clock.pending(), 0);
	clock.advance(1000);
	assert.equal(notices.length, 0);
});

test('end() clears the matching run and ignores a stale run', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent, runId: 'run-1' });
	watchdog.end({ childId: child, runId: 'run-0' });
	assert.equal(watchdog.phaseOf(child), 'counting');
	watchdog.end({ childId: child, runId: 'run-1' });
	assert.equal(watchdog.phaseOf(child), undefined);
	assert.equal(clock.pending(), 0);
	clock.advance(1000);
	assert.equal(notices.length, 0);
});

test('a fresh activation replaces prior state and starts a new countdown', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: child, parentId: parent, runId: 'run-1' });
	clock.advance(90);
	watchdog.observe({ childId: child, parentId: parent, runId: 'run-2' });
	assert.equal(watchdog.currentState(child).runId, 'run-2');
	clock.advance(99);
	assert.equal(notices.length, 0);
	clock.advance(1);
	assert.equal(notices.length, 1);
});

test('child and parent disposal both clear timers; dispose() clears everything', () => {
	const { clock, notices, watchdog } = setup({ timeoutMs: 100 });
	watchdog.observe({ childId: 'child-a', parentId: 'parent-a' });
	watchdog.observe({ childId: 'child-b', parentId: 'parent-a' });
	watchdog.observe({ childId: 'child-c', parentId: 'parent-c' });
	watchdog.agentDisposed('child-a');
	assert.equal(watchdog.phaseOf('child-a'), undefined);
	assert.equal(watchdog.phaseOf('child-b'), 'counting');
	watchdog.agentDisposed('parent-a');
	assert.equal(watchdog.phaseOf('child-b'), undefined);
	assert.equal(watchdog.phaseOf('child-c'), 'counting');
	watchdog.dispose();
	assert.equal(clock.pending(), 0);
	clock.advance(1000);
	assert.equal(notices.length, 0);
});

test('rejects unusable timeouts instead of arming a busy loop', () => {
	assert.throws(() => new AgentWatchdog({ timeoutMs: 0 }), RangeError);
	assert.throws(() => new AgentWatchdog({ timeoutMs: -1 }), RangeError);
	assert.throws(() => new AgentWatchdog({ timeoutMs: 1.5 }), RangeError);
	assert.throws(() => new AgentWatchdog({ timeoutMs: MAX_TIMER_DELAY_MS + 1 }), RangeError);
	// A 1 ms timer is technically valid and is what the manual harness uses.
	assert.equal(new AgentWatchdog({ timeoutMs: 1 }).timeoutMs, 1);
});

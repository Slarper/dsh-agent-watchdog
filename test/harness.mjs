/**
 * Manual, offline walk-through of the watchdog (no DSH process, no model calls).
 *
 *   node test/harness.mjs [timeoutMs]
 *
 * Uses a stand-in cordis context and real timers. The short timeout lets you
 * watch the whole state machine in seconds:
 *
 *   1. child starts -> no reply -> parent receives exactly one notice
 *   2. a parent -> child message resets it -> a second notice follows
 *   3. a child -> parent reply resets it -> the child settles -> timer cleared
 */

import { apply } from '../index.js';

const timeoutMs = Number(process.argv[2] ?? 500);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listeners = new Map();
const agents = new Map();
const notices = [];
const emit = (event, payload) => {
	for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
};
const ctx = {
	logger: {
		info: (message) => console.log(`[info] ${message}`),
		warn: (message) => console.log(`[warn] ${message}`),
		debug: () => {},
	},
	on(event, listener) {
		let set = listeners.get(event);
		if (set === undefined) listeners.set(event, (set = new Set()));
		set.add(listener);
		return () => set.delete(listener);
	},
	agents: {
		get: (id) => agents.get(id),
		list: () => [...agents.values()],
	},
	subagents: {
		listChildren: async (parentId) =>
			[...agents.values()]
				.filter((agent) => agent.session.header.parentSession === parentId)
				.map((agent) => ({ id: agent.id, label: agent.label })),
	},
};

function addAgent(id, { parentId, label } = {}) {
	const header = parentId === undefined ? { id } : { id, parentSession: parentId, origin: 'subagent' };
	const agent = {
		id,
		label,
		status: 'idle',
		session: { header },
		followup(message) {
			notices.push({ agentId: id, message });
			console.log(`[parent ${id}] received notice: ${message.source.summary}`);
			emit('agent/inbox/inserted', { agent, message });
		},
		steer(message) {
			this.followup(message);
		},
	};
	agents.set(id, agent);
	return agent;
}

const parent = addAgent('parent-demo');
const child = addAgent('child-demo', { parentId: 'parent-demo', label: 'slow research' });

const dispose = apply(ctx, { timeoutMs });
console.log(`watchdog enabled with timeout ${timeoutMs} ms`);
emit('subagent/start', { runId: 'run-demo-1', provider: 'spawn', id: child.id, local: true });

console.log(`waiting ${timeoutMs} ms for the first timeout...`);
await sleep(timeoutMs + 100);
if (notices.length !== 1) throw new Error(`expected 1 notice, got ${notices.length}`);

console.log('sending a parent -> child message (resets the timer)...');
emit('agent/inbox/inserted', {
	agent: child,
	message: { source: { kind: 'agent-message', senderSessionId: parent.id } },
});

console.log(`again waiting ${timeoutMs} ms for the second timeout...`);
await sleep(timeoutMs + 100);
if (notices.length !== 2) throw new Error(`expected 2 notices, got ${notices.length}`);

console.log('sending a child -> parent reply and settling the child (clears the timer)...');
emit('agent/inbox/inserted', {
	agent: parent,
	message: { source: { kind: 'agent-message', senderSessionId: child.id } },
});
emit('subagent/end', { runId: 'run-demo-1', provider: 'spawn', id: child.id, local: true, stopReason: 'completed' });
await sleep(timeoutMs + 100);
if (notices.length !== 2) throw new Error(`timer leaked: ${notices.length} notices`);
dispose();
console.log('OK: one notice per cycle, reset on contact, cleanup after end');

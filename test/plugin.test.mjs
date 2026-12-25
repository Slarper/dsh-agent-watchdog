/**
 * Plugin wiring tests: real timers at a short interval, a stand-in cordis
 * context, real Agent inbox events. No DSH process or model call is started.
 *
 *   node --test test/plugin.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, resolveOptions } from '../index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let messageCounter = 0;
function agentMessage(senderSessionId) {
	messageCounter += 1;
	return {
		id: `message-${messageCounter}`,
		role: 'user',
		content: [{ type: 'text', text: 'hello from an agent' }],
		source: { kind: 'agent-message', form: 'relay', senderSessionId },
	};
}

/**
 * A minimal stand-in for the parts of the DSH context this plugin touches.
 * `followup`/`steer` also publish the inbox event, as the real Agent does, so
 * the tests exercise the loop that would otherwise see the watchdog's own
 * notice.
 */
function createHarness({ timeoutMs = 60, labels = {} } = {}) {
	const listeners = new Map();
	const agents = new Map();
	const delivered = [];
	const logs = { info: [], warn: [], debug: [] };
	let disposePlugin;

	const emit = (event, payload) => {
		for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
	};

	const ctx = {
		logger: {
			info: (message) => logs.info.push(message),
			warn: (message) => logs.warn.push(message),
			debug: (message) => logs.debug.push(message),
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
					.map((agent) => ({ id: agent.id, label: labels[agent.id] })),
		},
	};

	function addAgent(id, { parentId, status = 'idle' } = {}) {
		const header =
			parentId === undefined
				? { id }
				: { id, parentSession: parentId, origin: 'subagent' };
		const agent = {
			id,
			status,
			session: { header },
			followup(message) {
				delivered.push({ agentId: id, method: 'followup', message });
				emit('agent/inbox/inserted', { agent, message });
			},
			steer(message) {
				delivered.push({ agentId: id, method: 'steer', message });
				emit('agent/inbox/inserted', { agent, message });
			},
		};
		agents.set(id, agent);
		return agent;
	}

	function disposeAgent(id) {
		const agent = agents.get(id);
		if (agent === undefined) return;
		agents.delete(id);
		emit('agent/disposed', { agent });
	}

	function startRun(childId, runId = 'run-1', local = true) {
		emit('subagent/start', { runId, provider: 'spawn', id: childId, local });
	}

	function endRun(childId, runId = 'run-1') {
		emit('subagent/end', {
			runId,
			provider: 'spawn',
			id: childId,
			local: true,
			stopReason: 'completed',
		});
	}

	function deliver(agentId, message) {
		const agent = agents.get(agentId);
		if (agent === undefined) throw new Error(`no live agent ${agentId}`);
		emit('agent/inbox/inserted', { agent, message });
	}

	function startPlugin(config = { timeoutMs }) {
		disposePlugin = apply(ctx, config);
	}

	function dispose() {
		disposePlugin?.();
		disposePlugin = undefined;
	}

	async function waitForDelivered(count, timeout = 2000) {
		const deadline = Date.now() + timeout;
		while (delivered.length < count) {
			if (Date.now() > deadline) {
				assert.fail(`timed out waiting for ${count} delivered notice(s); got ${delivered.length}`);
			}
			await sleep(5);
		}
	}

	function noticesFor(agentId) {
		return delivered.filter((item) => item.agentId === agentId);
	}

	return {
		ctx,
		logs,
		addAgent,
		disposeAgent,
		startRun,
		endRun,
		deliver,
		startPlugin,
		dispose,
		waitForDelivered,
		noticesFor,
		delivered,
	};
}

test('a silent local child notifies its parent once and then waits', async (t) => {
	const h = createHarness({ timeoutMs: 60, labels: { child: 'research task' } });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');

	await h.waitForDelivered(1);
	const [notice] = h.noticesFor('parent');
	assert.equal(notice.method, 'followup');
	assert.equal(notice.message.source.kind, 'agent-watchdog');
	assert.equal(notice.message.source.form, 'notice');
	assert.equal(notice.message.source.childSessionId, 'child');
	assert.equal(notice.message.source.parentSessionId, 'parent');
	assert.equal(notice.message.source.childLabel, 'research task');
	assert.match(notice.message.source.summary, /watchdog: 子代理 research task \(child\) 已超过/);
	assert.match(notice.message.content[0].text, /已超过 .* 秒未回复你（父代理）/);
	assert.match(notice.message.content[0].text, /send_message/);

	await sleep(200);
	assert.equal(h.noticesFor('parent').length, 1, 'waiting_parent must not repeat');
});

test('a parent -> child message rearms the timer for the next cycle', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');

	await h.waitForDelivered(1);
	h.deliver('child', agentMessage('parent'));
	await h.waitForDelivered(2);
	assert.equal(h.noticesFor('parent').length, 2);
	await sleep(200);
	assert.equal(h.noticesFor('parent').length, 2, 'the fresh cycle is the last one still waiting');
});

test('regular child -> parent replies are not reported as silence', async (t) => {
	const h = createHarness({ timeoutMs: 80 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');

	for (let index = 0; index < 5; index += 1) {
		await sleep(30);
		h.deliver('parent', agentMessage('child'));
	}
	h.endRun('child');
	await sleep(160);
	assert.equal(h.delivered.length, 0, 'a replying child never triggers a watchdog notice');
});

test('a settled child has its timer cleaned up', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');
	h.endRun('child');
	await sleep(180);
	assert.equal(h.delivered.length, 0);
});

test('disposing the child or its parent releases the timer', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');
	h.disposeAgent('parent');
	await sleep(180);
	assert.equal(h.delivered.length, 0);
});

test('disposing the plugin clears every pending timer', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.addAgent('child', { parentId: 'parent' });
	h.startRun('child');
	h.dispose();
	await sleep(180);
	assert.equal(h.delivered.length, 0);
});

test('a running parent is steered; existing children are adopted on enable', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.addAgent('parent', { status: 'running' });
	h.addAgent('child', { parentId: 'parent' });
	h.startPlugin(); // scans the already-live child instead of waiting for a start event
	await h.waitForDelivered(1);
	assert.equal(h.noticesFor('parent')[0].method, 'steer');
});

test('a watchdog notice to a watched parent does not reset that parent timer', async (t) => {
	const h = createHarness({ timeoutMs: 80 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('grandparent');
	h.addAgent('parent', { parentId: 'grandparent' });
	h.addAgent('child', { parentId: 'parent' });
	// Start the child's timer first, so its notice reaches the parent while the
	// parent's own timer is due at the same deadline.
	h.startRun('child');
	h.startRun('parent');

	await h.waitForDelivered(2);
	assert.equal(h.noticesFor('parent').length, 1);
	assert.equal(h.noticesFor('grandparent').length, 1);
	assert.match(h.noticesFor('parent')[0].message.source.summary, /子代理 child/);
	assert.match(h.noticesFor('grandparent')[0].message.source.summary, /子代理 parent/);
	await sleep(200);
	assert.equal(h.delivered.length, 2, 'both timers park in waiting_parent');
});

test('external one-shot children are ignored', async (t) => {
	const h = createHarness({ timeoutMs: 60 });
	t.after(() => h.dispose());
	h.startPlugin();
	h.addAgent('parent');
	h.startRun('external-child', 'run-external', false);
	await sleep(160);
	assert.equal(h.delivered.length, 0);
});

test('enabled:false installs nothing; resolveOptions applies the 120 s default', () => {
	assert.deepEqual(resolveOptions(undefined), { enabled: true, timeoutMs: 120_000, invalidTimeout: false });
	assert.deepEqual(resolveOptions({ enabled: false }), { enabled: false, timeoutMs: 120_000, invalidTimeout: false });
	assert.equal(resolveOptions({ timeoutMs: 500 }).timeoutMs, 500);
	assert.equal(resolveOptions({ timeoutMs: 0 }).timeoutMs, 120_000);
	assert.equal(resolveOptions({ timeoutMs: 0 }).invalidTimeout, true);
	assert.equal(resolveOptions({ timeoutMs: '250' }).timeoutMs, 250);
});

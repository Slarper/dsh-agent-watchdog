/**
 * DSH Agent Watchdog
 *
 * Every local subagent activation gets one independent timer. If the child has
 * not spoken to its direct parent through DSH's adjacent-Agent messaging for
 * `timeoutMs`, the parent receives one user-role notice (delivered through its
 * inbox, the same delivery path the runtime uses for subagent settlement
 * notices). The timer then parks in `waiting_parent` without a timer and is
 * rearmed only when the parent messages that child again, or when the child
 * replies.
 *
 * This is a plain profile bundle plugin. It imports no DSH package, so it keeps
 * working across DSH upgrades unless the events or Agent API below change:
 *   subagent/start, subagent/end, agent/inbox/inserted, agent/disposed
 *   Agent.followup() / Agent.steer() / Agent.status
 */

import { randomUUID } from 'node:crypto';
import { AgentWatchdog, DEFAULT_TIMEOUT_MS, MAX_TIMER_DELAY_MS } from './lib/watchdog.js';

export const name = 'agent-watchdog';

/** The Agent registry and the subagent service are the only services needed. */
export const inject = ['agents', 'subagents'];

/** Read and validate the row configuration, applying defaults. */
export function resolveOptions(raw) {
	const timeoutValue = raw?.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(raw.timeoutMs);
	const timeoutMs =
		Number.isSafeInteger(timeoutValue) && timeoutValue > 0 && timeoutValue <= MAX_TIMER_DELAY_MS
			? timeoutValue
			: DEFAULT_TIMEOUT_MS;
	return {
		enabled: raw?.enabled !== false,
		timeoutMs,
		invalidTimeout: raw?.timeoutMs !== undefined && timeoutMs === DEFAULT_TIMEOUT_MS && Number(raw.timeoutMs) !== DEFAULT_TIMEOUT_MS,
	};
}

/** Cap text at a code-point-safe length. */
function truncate(text, max) {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Human seconds for the configured timeout, e.g. 120 or 0.5. */
function secondsLabel(timeoutMs) {
	const seconds = timeoutMs / 1000;
	return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

/** Recursively freeze a freshly built message (the Agent input is immutable). */
function deepFreeze(value) {
	if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

/**
 * Build the model-visible notice. `form: 'notice'` renders as an expandable
 * context row in the Web chat instead of a normal human prompt, while the
 * parent model still sees the text as a user-role message.
 */
function buildNotice({ childId, parentId, label, timeoutMs }) {
	const seconds = secondsLabel(timeoutMs);
	const labelText = label === undefined ? childId : `${label} (${childId})`;
	const summary = truncate(`watchdog: 子代理 ${labelText} 已超过 ${seconds} 秒未回复父代理`, 120);
	const text =
		`watchdog: 子代理 ${labelText} 已超过 ${seconds} 秒未回复你（父代理）。` +
		'它可能仍在执行，也可能已经卡住；请决定是否继续等待，或用 ' +
		`send_message({ agent_id: "${childId}", message: "..." }) 联系它。` +
		`父代理向该子代理发送消息后，计时器会重新从 ${seconds} 秒开始计时；` +
		'在你联系它或它再次回复之前，此提醒不会重复。';
	const message = {
		id: randomUUID(),
		role: 'user',
		content: [{ type: 'text', text }],
		source: {
			kind: 'agent-watchdog',
			form: 'notice',
			summary,
			childSessionId: childId,
			parentSessionId: parentId,
			...(label === undefined ? {} : { childLabel: label }),
			timeoutMs,
		},
	};
	return deepFreeze(message);
}

/** Direct-parent session id of a child session, when it really is a subagent. */
function parentOf(child) {
	const header = child?.session?.header;
	if (header === undefined || header === null) return undefined;
	if (header.origin !== 'subagent') return undefined;
	const parentId = header.parentSession;
	return typeof parentId === 'string' && parentId !== '' ? parentId : undefined;
}

/**
 * Resolve the durable task label from the parent's catalog. The label is
 * cosmetic: a missing catalog or unknown entry degrades to the child id.
 */
async function labelOf(ctx, childId, parentId) {
	try {
		if (typeof ctx.subagents.listChildren !== 'function') return undefined;
		// The label is cosmetic; never let a slow catalog read hold up the notice.
		const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(2_000) : undefined;
		const children = await ctx.subagents.listChildren(parentId, signal);
		const entry = children.find((candidate) => candidate.id === childId);
		const label = entry?.label;
		return typeof label === 'string' && label.trim() !== '' ? label.trim() : undefined;
	} catch (error) {
		ctx.logger?.debug?.(
			`agent-watchdog: could not read the label of child ${childId}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

/** Deliver one notice to the exact live parent, if the state is still current. */
async function notifyParent(ctx, state, options, watchdog) {
	const parent = ctx.agents.get(state.parentId);
	if (parent === undefined) {
		watchdog.removeIfCurrent(state.childId, state);
		return;
	}
	const child = ctx.agents.get(state.childId);
	if (child === undefined) {
		watchdog.removeIfCurrent(state.childId, state);
		return;
	}

	const label = await labelOf(ctx, state.childId, state.parentId);

	// A parent->child message, a child reply, an end, or a newer activation may
	// have arrived while the label was resolved. Never notify from stale state.
	if (watchdog.currentState(state.childId) !== state || state.phase !== 'waiting_parent') return;
	if (ctx.agents.get(state.parentId) !== parent || ctx.agents.get(state.childId) !== child) return;

	const message = buildNotice({
		childId: state.childId,
		parentId: state.parentId,
		label,
		timeoutMs: options.timeoutMs,
	});
	try {
		// This callback runs from a detached timer. Do not inherit whichever
		// Agent's initiator context happened to schedule it.
		const deliver = () => {
			if (parent.status === 'running') parent.steer(message);
			else parent.followup(message);
		};
		if (typeof ctx.agents.withoutInitiator === 'function') ctx.agents.withoutInitiator(deliver);
		else deliver();
		ctx.logger?.info?.(
			`agent-watchdog: notified parent ${state.parentId} that child ${state.childId} was silent for ${options.timeoutMs} ms`,
		);
	} catch (error) {
		// One notice per waiting phase is the contract. A failed delivery is
		// logged and does not re-arm the timer or retry in a loop.
		ctx.logger?.warn?.(
			`agent-watchdog: could not deliver the timeout notice for child ${state.childId}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function apply(ctx, config) {
	const options = resolveOptions(config);
	if (options.invalidTimeout) {
		ctx.logger?.warn?.(
			`agent-watchdog: invalid timeoutMs ${JSON.stringify(config.timeoutMs)}; using ${DEFAULT_TIMEOUT_MS} ms`,
		);
	}
	if (!options.enabled) {
		ctx.logger?.info?.('agent-watchdog: disabled by configuration');
		return undefined;
	}

	let watchdog;
	watchdog = new AgentWatchdog({
		timeoutMs: options.timeoutMs,
		log: ctx.logger,
		onTimeout: (state) => notifyParent(ctx, state, options, watchdog),
	});

	// Existing live children: an HMR enable/reload should also watch activations
	// that started before this plugin instance. Their run identity is unknown;
	// the first later start/end event fills it in.
	for (const child of ctx.agents.list()) {
		const parentId = parentOf(child);
		if (parentId === undefined) continue;
		if (ctx.agents.get(parentId) === undefined) continue;
		watchdog.observe({ childId: child.id, parentId, child });
	}

	const disposers = [
		ctx.on('subagent/start', (info) => {
			if (!info.local) return; // External one-shot children have no local Agent or parent inbox.
			const child = ctx.agents.get(info.id);
			if (child === undefined) return;
			const parentId = parentOf(child);
			if (parentId === undefined) return;
			if (ctx.agents.get(parentId) === undefined) return;
			watchdog.observe({ childId: info.id, parentId, runId: info.runId, child });
		}),
		ctx.on('subagent/end', (info) => {
			watchdog.end({ childId: info.id, runId: info.runId });
		}),
		ctx.on('agent/inbox/inserted', ({ agent, message }) => {
			watchdog.messageInserted({ agentId: agent.id, message });
		}),
		ctx.on('agent/disposed', ({ agent }) => {
			watchdog.agentDisposed(agent.id);
		}),
	];

	ctx.logger?.info?.(
		`agent-watchdog: enabled for local subagents (timeout ${options.timeoutMs} ms, ${watchdog.states.size} existing child(ren))`,
	);

	return () => {
		for (const dispose of disposers) dispose();
		watchdog.dispose();
		ctx.logger?.info?.('agent-watchdog: stopped');
	};
}

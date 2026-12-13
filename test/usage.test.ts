import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SessionUsage, TranscriptEvent } from '../../application';
import { type ChatRecord, keptUsage, latestUsage, startsAfresh } from '../src/shared.ts';
import { KnownUsage } from '../src/view/usage.ts';

const streams = JSON.parse(readFileSync(new URL('./streams.json', import.meta.url), 'utf8')) as Record<'opencode' | 'claude-code', Record<string, [number, TranscriptEvent][]>>;
const eventsOf = (runtime: 'opencode' | 'claude-code', turn: string): TranscriptEvent[] => streams[runtime][turn]!.map(([, event]) => event);
const usageEvent = (contextUsed: number, contextWindow: number, costAmount: number | null = null): TranscriptEvent => ({ type: 'usage', usage: { contextUsed, contextWindow, costAmount, costCurrency: costAmount === null ? null : 'USD' }, timestamp: null });

// Every usage the transcript is given, as the line under it draws them.
const drawn = (known: KnownUsage, events: readonly TranscriptEvent[]): SessionUsage[] =>
  events.flatMap((event) => known.event(event) ?? []).flatMap((event) => (event.type === 'usage' || event.type === 'done' ? [event.usage] : []));

test('OpenCode reports a context of zero for a turn cancelled, failed or not counted: the last real one is kept, with the newer cost', () => {
  const known = new KnownUsage();
  assert.deepEqual(drawn(known, eventsOf('opencode', 'tool')).at(-1), { contextUsed: 22000, contextWindow: 1000000, costAmount: 0.0606, costCurrency: 'USD' });
  for (const turn of ['cancelled', 'failed', 'nousage']) {
    assert.ok(eventsOf('opencode', turn).some((event) => event.type === 'usage' && event.usage.contextUsed === 0), `${turn} reports zero`);
    for (const shown of drawn(known, eventsOf('opencode', turn))) assert.deepEqual([shown.contextUsed, shown.contextWindow], [22000, 1000000], turn);
  }
  assert.equal(drawn(known, eventsOf('opencode', 'nousage')).at(-1)!.costAmount, 0.0798);
});

test('no context is given to draw until a real one is known', () => {
  const known = new KnownUsage();
  assert.equal(known.event(usageEvent(0, 1000000, 0.06)), null);
  assert.deepEqual(drawn(known, eventsOf('opencode', 'cancelled')), [{ contextUsed: 0, contextWindow: 0, costAmount: 0.0606, costCurrency: 'USD' }], 'a turn\'s end is still drawn, with no window to draw a context of');
  assert.deepEqual(drawn(known, [usageEvent(21000, 1000000)]), [{ contextUsed: 21000, contextWindow: 1000000, costAmount: 0.0606, costCurrency: 'USD' }]);
});

test('Claude Code reports no cost while a turn runs: the last one is kept until the turn\'s own', () => {
  const known = new KnownUsage();
  drawn(known, eventsOf('claude-code', 'tool'));
  const shown = drawn(known, eventsOf('claude-code', 'cancelled'));
  assert.deepEqual(shown[0], { contextUsed: 23001, contextWindow: 1000000, costAmount: eventsOf('claude-code', 'tool').flatMap((event) => (event.type === 'done' ? [event.usage.costAmount] : []))[0], costCurrency: 'USD' });
  assert.equal(shown.every((one) => one.costAmount !== null), true);
});

test('a replayed history, which reports no usage, ends with what is known; a smaller real context, as after a compaction, takes its place; another conversation starts from nothing', () => {
  const known = new KnownUsage();
  for (const runtime of ['opencode', 'claude-code'] as const) assert.deepEqual(known.history(eventsOf(runtime, 'replay')), eventsOf(runtime, 'replay'), 'nothing is known yet');
  drawn(known, eventsOf('opencode', 'tool'));
  const replayed = known.history(eventsOf('opencode', 'replay'));
  assert.deepEqual(replayed.at(-1), usageEvent(22000, 1000000, 0.0606));
  assert.equal(replayed.length, eventsOf('opencode', 'replay').length + 1);
  assert.deepEqual(drawn(known, [usageEvent(4000, 1000000, 0.07)]).at(-1), { contextUsed: 4000, contextWindow: 1000000, costAmount: 0.07, costCurrency: 'USD' });
  assert.deepEqual(known.history([usageEvent(5000, 200000)]).at(-1), usageEvent(5000, 200000, 0.07), 'a level the history gives is newer');
  known.start(null);
  assert.deepEqual(known.history([]), []);
});

test('usage starts from what a chat keeps, which holds for the conversation the chat is in alone, and an older record keeps none', () => {
  const chat = { sessionId: 'session-2', agentSessionId: 'agent-a' } as ChatRecord;
  const kept = { agentSessionId: 'agent-a', contextUsed: 48000, contextWindow: 200000, costAmount: 0.2, costCurrency: 'USD' };
  assert.equal(keptUsage(chat), null);
  assert.equal(keptUsage({ ...chat, usage: null }), null);
  assert.equal(keptUsage({ ...chat, usage: kept }), kept);
  assert.equal(keptUsage({ ...chat, agentSessionId: 'agent-b', usage: kept }), null);
  assert.equal(keptUsage({ ...chat, agentSessionId: null, usage: { ...kept, agentSessionId: 'session-2' } })?.contextUsed, 48000, 'an agent that gives its conversation no id');
  assert.equal(keptUsage({ ...chat, sessionId: 'session-3', agentSessionId: null, usage: { ...kept, agentSessionId: 'session-2' } }), null, 'and cannot go on with it in another session');
  const known = new KnownUsage();
  known.start(kept);
  assert.deepEqual(known.history([]), [usageEvent(48000, 200000, 0.2)]);
});

test('each figure reported takes the place of the one known only when it is real', () => {
  const known = { contextUsed: 48000, contextWindow: 200000, costAmount: 0.2, costCurrency: 'USD' };
  const nothing = { contextUsed: 0, contextWindow: 0, costAmount: null, costCurrency: null };
  assert.deepEqual(latestUsage(known, nothing), known);
  assert.deepEqual(latestUsage(known, { contextUsed: 0, contextWindow: 1000000, costAmount: 0.3, costCurrency: 'EUR' }), { contextUsed: 48000, contextWindow: 1000000, costAmount: 0.3, costCurrency: 'EUR' });
  assert.deepEqual(latestUsage(known, { ...nothing, contextUsed: 9000, contextWindow: 200000 }), { ...known, contextUsed: 9000 });
  assert.deepEqual(latestUsage(null, nothing), nothing);
});

test('a command that starts the conversation afresh is told from one that compacts it', () => {
  for (const prompt of ['/clear', ' /new', '/reset now', [{ type: 'text' as const, text: '/clear' }]]) assert.equal(startsAfresh(prompt), true, JSON.stringify(prompt));
  for (const prompt of ['/compact', '/newer', 'please /clear', '']) assert.equal(startsAfresh(prompt), false, prompt);
});

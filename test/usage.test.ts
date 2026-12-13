import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SessionUsage, TranscriptEvent } from '../../application';
import { KnownUsage } from '../src/view/usage.ts';

const streams = JSON.parse(readFileSync(new URL('./streams.json', import.meta.url), 'utf8')) as Record<'opencode' | 'claude-code', Record<string, [number, TranscriptEvent][]>>;
const eventsOf = (runtime: 'opencode' | 'claude-code', turn: string): TranscriptEvent[] => streams[runtime][turn]!.map(([, event]) => event);
const usage = (contextUsed: number, contextWindow: number, costAmount: number | null = null): TranscriptEvent => ({ type: 'usage', usage: { contextUsed, contextWindow, costAmount, costCurrency: costAmount === null ? null : 'USD' }, timestamp: null });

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
  assert.equal(known.event(usage(0, 1000000, 0.06)), null);
  assert.deepEqual(drawn(known, eventsOf('opencode', 'cancelled')), [{ contextUsed: 0, contextWindow: 0, costAmount: 0.0606, costCurrency: 'USD' }], 'a turn\'s end is still drawn, with no window to draw a context of');
  assert.deepEqual(drawn(known, [usage(21000, 1000000)]), [{ contextUsed: 21000, contextWindow: 1000000, costAmount: 0.0606, costCurrency: 'USD' }]);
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
  assert.deepEqual(replayed.at(-1), usage(22000, 1000000, 0.0606));
  assert.equal(replayed.length, eventsOf('opencode', 'replay').length + 1);
  assert.deepEqual(drawn(known, [usage(4000, 1000000, 0.07)]).at(-1), { contextUsed: 4000, contextWindow: 1000000, costAmount: 0.07, costCurrency: 'USD' });
  assert.deepEqual(known.history([usage(5000, 200000)]).at(-1), usage(5000, 200000, 0.07), 'a level the history gives is newer');
  known.forget();
  assert.deepEqual(known.history([]), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PromptContentPart, TranscriptEvent } from '../../application';
import { MARKER, RULES, losesRules, spokenPrompt, withoutSpoken } from '../src/spoken.ts';

const turnStart = (userPrompt: string): TranscriptEvent => ({ type: 'turn_start', userPrompt, turnId: null, timestamp: null });
const textsOf = (prompt: ReturnType<typeof spokenPrompt>): string[] => (prompt as readonly PromptContentPart[]).map((part) => (part.type === 'text' ? part.text : part.type));

test('a spoken turn carries the marker after the person\'s words, as a part of its own, and the rules only when asked for', () => {
  assert.deepEqual(textsOf(spokenPrompt('Run it.', true)), ['Run it.', `<system-reminder>\n${MARKER}\n\n${RULES}\n</system-reminder>`]);
  assert.deepEqual(textsOf(spokenPrompt('Run it.', false)), ['Run it.', `<system-reminder>\n${MARKER}\n</system-reminder>`]);
  assert.deepEqual(textsOf(spokenPrompt([{ type: 'text', text: 'Look' }, { type: 'image', mimeType: 'image/png', data: new Uint8Array(), uri: null }], false)), ['Look', 'image', `<system-reminder>\n${MARKER}\n</system-reminder>`]);
  assert.ok(MARKER.length < 160, 'the marker is paid for on every spoken turn');
});

test('a prompt is drawn without the block, live with its parts joined or replayed part by part, and a prompt that only looks like it is left alone', () => {
  for (const rules of [true, false]) {
    const texts = textsOf(spokenPrompt('Run it.', rules));
    assert.deepEqual(withoutSpoken(turnStart(texts.join('\n'))), turnStart('Run it.'));
    assert.deepEqual(texts.flatMap((text) => withoutSpoken(turnStart(text)) ?? []), [turnStart('Run it.')]);
  }
  const typed = turnStart('Why is <system-reminder>\nSpoken.\n</system-reminder> in my log?\n');
  assert.equal(withoutSpoken(typed), typed);
  assert.equal(withoutSpoken(turnStart('')) !== null, true, 'a prompt of an image alone keeps its turn');
  const other: TranscriptEvent = { type: 'mode', modeId: 'plan', timestamp: null };
  assert.equal(withoutSpoken(other), other);
});

test('the histories OpenCode and Claude Code replay of a spoken turn show only what the person said', () => {
  const streams = JSON.parse(readFileSync(new URL('./streams.json', import.meta.url), 'utf8')) as Record<string, { replay: [number, TranscriptEvent][] }>;
  for (const runtime of ['opencode', 'claude-code']) {
    const prompts = streams[runtime]!.replay.flatMap(([, event]) => withoutSpoken(event) ?? []).flatMap((event) => (event.type === 'turn_start' ? [event.userPrompt] : []));
    assert.deepEqual(prompts.slice(0, 3), ['hello', 'THINK please', 'HOLD on'], runtime);
  }
});

test('a command that compacts or clears the conversation loses the rules, and no other prompt does', () => {
  for (const prompt of ['/compact', ' /compact keep the plan', '/clear', '/new', [{ type: 'text' as const, text: '/reset' }]]) assert.equal(losesRules(prompt), true, JSON.stringify(prompt));
  for (const prompt of ['/compactor', '/review', 'run /compact', 'clear it']) assert.equal(losesRules(prompt), false, prompt);
});

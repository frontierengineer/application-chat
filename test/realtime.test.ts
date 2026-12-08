import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LiveTranscriptionEvent, Result, TranscriptEvent, UtteranceEvent } from '../../application';
import { Realtime, type RealtimeState } from '../src/view/realtime.ts';

const ok = { ok: true as const, value: undefined };
const tick = (ms = 0): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

interface Spoken { written: string[]; ended: boolean; cancelled: boolean; hear: (event: UtteranceEvent) => void }

class Fakes {
  heard: ((event: LiveTranscriptionEvent) => void) | null = null;
  liveAnswer: Result<unknown> | null = null;
  speakAnswer: Result<unknown> | null = null;
  liveCancelled = 0;
  utterances: Spoken[] = [];
  sent: string[] = [];
  sendAnswer: Result<unknown> = { ok: true, value: {} };
  states: RealtimeState[] = [];
  realtime: Realtime;

  constructor() {
    this.realtime = new Realtime({
      language: 'en-US',
      t: (token, values) => `${token}${values ? ` ${JSON.stringify(values)}` : ''}`,
      transcription: {
        live: async (_options, handler) => {
          if (this.liveAnswer) return this.liveAnswer as never;
          this.heard = handler;
          return { ok: true, value: { judgesTurns: false, flush: async () => ok, stop: async () => ok, cancel: () => { this.liveCancelled += 1; } } };
        },
      },
      synthesis: {
        voices: async () => ({ ok: true, value: [] }),
        speak: async (_options, handler) => {
          if (this.speakAnswer) return this.speakAnswer as never;
          const spoken: Spoken = { written: [], ended: false, cancelled: false, hear: handler };
          this.utterances.push(spoken);
          return { ok: true, value: {
            write: async (text: string) => { spoken.written.push(text); return ok; },
            flush: async () => ok,
            end: async () => { spoken.ended = true; return ok; },
            cancel: () => { spoken.cancelled = true; },
          } };
        },
      },
      send: async (text) => { this.sent.push(text); return this.sendAnswer; },
      changed: (state) => { this.states.push(state); },
    }, 5);
  }

  get phase(): string {
    return this.realtime.state().phase;
  }

  say(...events: LiveTranscriptionEvent[]): void {
    for (const event of events) this.heard?.(event);
  }

  agent(...events: TranscriptEvent[]): void {
    for (const event of events) this.realtime.agent(event);
  }
}

const text = (id: string, delta: string, partial = true, full: string | null = null): TranscriptEvent => ({ type: 'text', id, delta, partial, text: full, timestamp: null });
const turnStart = (prompt: string): TranscriptEvent => ({ type: 'turn_start', userPrompt: prompt, turnId: 't', timestamp: null });
const done = (): TranscriptEvent => ({ type: 'done', stopReason: 'end_turn', usage: { contextUsed: 0, contextWindow: 0, costAmount: null, costCurrency: null }, timestamp: null });
const final = (text: string): LiveTranscriptionEvent => ({ kind: 'final', utteranceId: 'u', text, startMs: 0, endMs: 1, words: null });

test('what the person says settles and goes as one prompt; partials show as heard until then, and noise is never sent', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  assert.equal(fakes.phase, 'listening');
  fakes.say({ kind: 'speech-started', atMs: 0 }, { kind: 'partial', utteranceId: 'u', text: 'fix the' });
  assert.deepEqual([fakes.phase, fakes.realtime.state().heard], ['hearing', 'fix the']);
  fakes.say(final('Fix the login test,'), { kind: 'speech-started', atMs: 900 });
  await tick(20);
  assert.deepEqual(fakes.sent, []);
  fakes.say(final('then run it.'));
  await tick(20);
  assert.deepEqual(fakes.sent, ['Fix the login test, then run it.']);
  assert.equal(fakes.phase, 'waiting');
  fakes.say({ kind: 'speech-started', atMs: 3000 }, final('[BLANK_AUDIO]'), final(' . '));
  await tick(20);
  assert.deepEqual(fakes.sent, ['Fix the login test, then run it.']);
});

test("the agent's reply is spoken as it streams, without its code, in one interruptible utterance that ends with the turn", async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.agent(turnStart('hi'), { type: 'thinking', id: 'k', delta: 'Thinking hard', partial: true, text: null, timestamp: null });
  assert.equal(fakes.utterances.length, 0);
  fakes.agent(text('a', 'Sure, here is the '), text('a', 'fix:\n```ts\nconst a = 1;\n```\nIt '), text('a', '', false, 'Sure, here is the fix:\n```ts\nconst a = 1;\n```\nIt works.'));
  fakes.agent(text('b', 'All done'), done());
  await tick();
  assert.equal(fakes.utterances.length, 1);
  assert.equal(fakes.utterances[0]!.written.join(''), 'Sure, here is the fix:\nIt works.\nAll done.\n');
  assert.equal(fakes.utterances[0]!.ended, true);
  fakes.utterances[0]!.hear({ kind: 'started' });
  assert.equal(fakes.phase, 'speaking');
  fakes.utterances[0]!.hear({ kind: 'ended', reason: 'finished' });
  assert.equal(fakes.phase, 'listening');
});

test('speaking over the reply silences what is left of it and sends what the person said, which the host sends after cancelling the turn', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.agent(turnStart('hi'), text('a', 'A long answer that goes on '));
  await tick();
  const first = fakes.utterances[0]!;
  first.hear({ kind: 'started' });
  fakes.say({ kind: 'speech-started', atMs: 0 });
  assert.equal(fakes.phase, 'hearing');
  first.hear({ kind: 'ended', reason: 'interrupted', spokenText: 'A long', playedMs: 400 });
  fakes.say(final('Stop, do the other thing.'));
  await tick(20);
  assert.deepEqual(fakes.sent, ['Stop, do the other thing.']);
  assert.equal(first.cancelled, true);
  fakes.agent(text('a', 'and on and on.'), done());
  await tick();
  assert.deepEqual(first.written, ['A long answer that goes on ']);
  fakes.agent(turnStart('Stop, do the other thing.'), text('c', 'Doing the other thing.'), done());
  await tick();
  assert.equal(fakes.utterances.length, 2);
  assert.equal(fakes.utterances[1]!.written.join(''), 'Doing the other thing.\n');
});

test('a microphone or engine that cannot be had is said and leaves it off; a reply that cannot be spoken is said and listening goes on', async () => {
  const fakes = new Fakes();
  fakes.liveAnswer = { ok: false, unavailable: true, message: 'No Speech Transcriber is placed.' };
  await fakes.realtime.start();
  assert.equal(fakes.phase, 'failed');
  assert.equal(fakes.realtime.state().problem, 'realtime.no_listening {"reason":"No Speech Transcriber is placed."}');
  assert.equal(fakes.realtime.on, false);
  fakes.liveAnswer = null;
  fakes.speakAnswer = { ok: false, unavailable: true, message: 'No Speech Synthesizer is placed.' };
  await fakes.realtime.start();
  fakes.agent(turnStart('hi'), text('a', 'Hello there '), done());
  await tick();
  assert.equal(fakes.phase, 'listening');
  assert.equal(fakes.realtime.state().problem, 'realtime.no_speaking {"reason":"No Speech Synthesizer is placed."}');
});

test('a microphone taken by another view or a lost transcriber stops it, saying why; stopping it lets go of the microphone and the reply', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.say({ kind: 'ended', reason: 'mic-taken' });
  assert.equal(fakes.phase, 'failed');
  assert.equal(fakes.realtime.state().problem, 'realtime.stopped_listening {"reason":"realtime.mic_taken"}');
  await fakes.realtime.start();
  fakes.agent(turnStart('hi'), text('a', 'Hello there '));
  await tick();
  fakes.realtime.stop();
  await tick();
  assert.deepEqual([fakes.phase, fakes.liveCancelled, fakes.utterances[0]!.cancelled], ['off', 1, true]);
  fakes.agent(turnStart('again'), text('b', 'More words '));
  await tick();
  assert.equal(fakes.utterances.length, 1);
});

test('a prompt the agent refuses is said and listening goes on', async () => {
  const fakes = new Fakes();
  fakes.sendAnswer = { ok: false, retriable: true, message: 'The agent is not running.' };
  await fakes.realtime.start();
  fakes.say({ kind: 'speech-started', atMs: 0 }, final('Hello.'));
  await tick(20);
  assert.deepEqual([fakes.phase, fakes.realtime.state().problem], ['listening', 'The agent is not running.']);
});

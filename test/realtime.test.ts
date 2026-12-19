import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { LiveTranscriptionEvent, Result, TranscriptEvent, UtteranceEvent } from '../../application';
import { Realtime, type RealtimeState } from '../src/view/realtime.ts';

const ok = { ok: true as const, value: undefined };
const tick = (ms = 0): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

// flushed is all that had been written each time the synthesizer was told to speak what it holds.
interface Spoken { written: string[]; flushed: string[]; ended: boolean; cancelled: boolean; hear: (event: UtteranceEvent) => void }

class Fakes {
  heard: ((event: LiveTranscriptionEvent) => void) | null = null;
  liveAnswer: Result<unknown> | null = null;
  speakAnswer: Result<unknown> | null = null;
  liveCancelled = 0;
  utterances: Spoken[] = [];
  sent: string[] = [];
  asked: unknown = null;
  sendAnswer: Result<unknown> = { ok: true, value: {} };
  states: RealtimeState[] = [];
  realtime: Realtime;

  constructor() {
    this.realtime = new Realtime({
      language: 'en-US',
      conversation: 'chat:7',
      t: (token, values) => `${token}${values ? ` ${JSON.stringify(values)}` : ''}`,
      transcription: {
        live: async (options, handler) => {
          this.asked = options;
          if (this.liveAnswer) return this.liveAnswer as never;
          this.heard = handler;
          return { ok: true, value: { id: 'heard-1', applicationId: 'github.com/acme/scribe', judgesTurns: false, flush: async () => ok, stop: async () => ok, cancel: () => { this.liveCancelled += 1; } } };
        },
      },
      synthesis: {
        voices: async () => ({ ok: true, value: [] }),
        speak: async (_options, handler) => {
          if (this.speakAnswer) return this.speakAnswer as never;
          const spoken: Spoken = { written: [], flushed: [], ended: false, cancelled: false, hear: handler };
          this.utterances.push(spoken);
          return { ok: true, value: {
            id: 'said-1',
            applicationId: 'github.com/acme/voice',
            write: async (text: string) => { spoken.written.push(text); return ok; },
            flush: async () => { spoken.flushed.push(spoken.written.join('')); return ok; },
            end: async () => { spoken.ended = true; return ok; },
            cancel: () => { spoken.cancelled = true; },
          } };
        },
      },
      send: async (text) => { this.sent.push(text); return this.sendAnswer; },
      changed: (state) => { this.states.push(state); },
    }, 5, 30);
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
const final = (text: string, endMs = 1): LiveTranscriptionEvent => ({ kind: 'final', utteranceId: 'u', text, startMs: 0, endMs, words: null });

test('what the person says settles and goes as one prompt; partials show as heard until then, and noise is never sent', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  assert.equal(fakes.phase, 'listening');
  fakes.say({ kind: 'speech-started', atMs: 0 }, { kind: 'partial', utteranceId: 'u', text: 'fix the' });
  assert.deepEqual([fakes.phase, fakes.realtime.state().heard], ['hearing', 'fix the']);
  fakes.say(final('Fix the login test,'), { kind: 'speech-started', atMs: 900 });
  await tick(20);
  assert.deepEqual(fakes.sent, []);
  fakes.say(final('then run it.', 2000));
  await tick(20);
  assert.deepEqual(fakes.sent, ['Fix the login test, then run it.']);
  assert.equal(fakes.phase, 'waiting');
  fakes.say({ kind: 'speech-started', atMs: 3000 }, { kind: 'partial', utteranceId: 'u', text: '*sigh*' });
  assert.equal(fakes.realtime.state().heard, '');
  for (const sound of ['[BLANK_AUDIO]', ' . ', '*sigh*', '(beep', '(sigh) *cough*', '♪']) fakes.say(final(sound, 3500));
  await tick(20);
  assert.deepEqual(fakes.sent, ['Fix the login test, then run it.']);
});

test('words settled while the person speaks again go with what they say next, and a sound with no words in it is heard out', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.say({ kind: 'speech-started', atMs: 0 }, { kind: 'speech-started', atMs: 1500 }, final('Open the log,', 800));
  await tick(20);
  assert.deepEqual([fakes.sent, fakes.phase], [[], 'hearing'], 'the person is still speaking');
  fakes.say(final('then read me the last line.', 3000), { kind: 'speech-ended', atMs: 3000 });
  await tick(20);
  assert.deepEqual(fakes.sent, ['Open the log, then read me the last line.']);
  fakes.agent(turnStart('Open the log'), text('a', 'It says the build passed. '));
  await tick();
  fakes.utterances[0]!.hear({ kind: 'started' });
  fakes.say({ kind: 'speech-started', atMs: 9000 });
  assert.equal(fakes.phase, 'hearing');
  fakes.say({ kind: 'speech-ended', atMs: 9300 });
  assert.equal(fakes.phase, 'speaking', 'a cough leaves the reply playing on');
  fakes.agent(done());
  fakes.say({ kind: 'speech-started', atMs: 9600 }, { kind: 'speech-ended', atMs: 9900 });
  assert.equal(fakes.phase, 'speaking', 'and so once the turn is over and its last words still play');
  await tick(20);
  assert.equal(fakes.sent.length, 1);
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

// Turns as OpenCode 1.19.6 and the Claude Agent adapter 0.108.0 streamed them, as the platform translates them for an
// Application. The events and their order are the agents' own; the words and the pace, in milliseconds from the prompt,
// are those of the stand-in model server they were run against, so no model's speed is to be read from them.
type Stream = readonly (readonly [number, TranscriptEvent])[];
const streams = JSON.parse(readFileSync(new URL('./streams.json', import.meta.url), 'utf8')) as Record<'opencode' | 'claude-code', Record<'tool' | 'cancelled', Stream>>;

for (const runtime of ['opencode', 'claude-code'] as const) {
  test(`${runtime}: what is said before a tool runs is spoken whole when the tool is called, and the answer after it when the turn ends`, async () => {
    const fakes = new Fakes();
    await fakes.realtime.start();
    fakes.agent(turnStart('hi'));
    const events = streams[runtime].tool.map(([, event]) => event);
    const call = events.findIndex((event) => event.type === 'tool_call');
    const over = events.findIndex((event) => event.type === 'text' && !event.partial);
    fakes.agent(...events.slice(0, over));
    await tick();
    const spoken = fakes.utterances[0]!;
    assert.equal(spoken.written.join(''), 'Sure. I will read it ', 'the last word is held while it may go on');
    assert.deepEqual(spoken.flushed, [], 'nothing is flushed while the text streams');
    fakes.agent(...events.slice(over, call + 1));
    await tick();
    assert.deepEqual(spoken.flushed, ['Sure. I will read it now.\n']);
    fakes.agent(...events.slice(call + 1));
    await tick();
    assert.equal(spoken.written.join(''), 'Sure. I will read it now.\nIt says hello. That is all.\n');
    assert.equal(spoken.flushed.at(-1), 'Sure. I will read it now.\nIt says hello. That is all.\n');
    assert.deepEqual([spoken.flushed.length, spoken.ended, fakes.utterances.length], [2, true, 1]);
  });

  test(`${runtime}: an agent that goes quiet after its words, saying nothing of their end, has them spoken after a short quiet`, async () => {
    const fakes = new Fakes();
    await fakes.realtime.start();
    fakes.agent(turnStart('hi'));
    const events = streams[runtime].tool.map(([, event]) => event);
    const over = events.findIndex((event) => event.type === 'text' && !event.partial);
    fakes.agent(...events.slice(0, over));
    await tick(60);
    const spoken = fakes.utterances[0]!;
    assert.deepEqual(spoken.flushed, ['Sure. I will read it now. ']);
    fakes.agent(...events.slice(over));
    await tick();
    assert.equal(spoken.written.join(''), 'Sure. I will read it now. It says hello. That is all.\n', 'what was spoken is not said again');
    assert.equal(spoken.flushed.length, 2);
  });
}

test('whatever the agent goes on to has the words before it spoken, but not a report of its usage or mode, which may come in mid-sentence', async () => {
  const usage = { contextUsed: 10, contextWindow: 100, costAmount: null, costCurrency: null };
  const after: [TranscriptEvent, boolean][] = [
    [{ type: 'thinking', id: 'k', delta: 'Hm', partial: true, text: null, timestamp: null }, true],
    [{ type: 'tool_call', callId: 'c', name: 'AskUserQuestion', input: {}, partial: true, toolKind: 'other', status: 'pending', locations: [], content: [], timestamp: null }, true],
    [{ type: 'plan', entries: [], timestamp: null }, true],
    [{ type: 'error', code: 'x', message: 'Lost.', recoverable: true, timestamp: null }, true],
    [text('b', 'Next '), true],
    [{ type: 'usage', usage, timestamp: null }, false],
    [{ type: 'mode', modeId: 'plan', timestamp: null }, false],
  ];
  for (const [event, spokenNow] of after) {
    const fakes = new Fakes();
    await fakes.realtime.start();
    fakes.agent(turnStart('hi'), text('a', 'Here is what I'), event);
    await tick();
    assert.deepEqual(fakes.utterances[0]!.flushed[0], spokenNow ? 'Here is what I.\n' : undefined, event.type);
    fakes.realtime.stop();
  }
});

test('a quiet in the middle of a word or a sentence speaks nothing early, and the sentence is spoken once it is whole', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.agent(turnStart('hi'), text('a', 'It is on version 3.'));
  await tick(60);
  const spoken = fakes.utterances[0]!;
  assert.deepEqual([spoken.written.join(''), spoken.flushed], ['It is on version ', []]);
  fakes.agent(text('a', '5 of the'));
  await tick(60);
  assert.deepEqual([spoken.written.join(''), spoken.flushed], ['It is on version 3.5 of ', []]);
  fakes.agent(text('a', ' build.'));
  await tick(60);
  assert.deepEqual(spoken.flushed, ['It is on version 3.5 of the build. ']);
  fakes.agent(text('a', ' Shall I go on?'));
  await tick(60);
  assert.equal(spoken.flushed.at(-1), 'It is on version 3.5 of the build.  Shall I go on? ');
  await tick(60);
  assert.equal(spoken.flushed.length, 2, 'a longer quiet flushes nothing more');
});

test('a reply spoken over or stopped is told nothing more, though a quiet was waited for', async () => {
  for (const silence of [
    (fakes: Fakes) => fakes.say({ kind: 'speech-started', atMs: 0 }, final('Stop.'), { kind: 'turn-ended', atMs: 900 }),
    (fakes: Fakes) => fakes.realtime.stop(),
  ]) {
    const fakes = new Fakes();
    await fakes.realtime.start();
    fakes.agent(turnStart('hi'), text('a', 'All of it is done.'));
    silence(fakes);
    await tick(60);
    assert.deepEqual(fakes.utterances.map((spoken) => [spoken.written, spoken.flushed]), [[[], []]]);
  }
});

test('of the surfaces talking in one chat, the one the person was heard at as their words settled sends them and speaks the reply, though they walk on', async () => {
  const kitchen = new Fakes();
  const lounge = new Fakes();
  const both = [kitchen, lounge];
  for (const surface of both) await surface.realtime.start();
  assert.deepEqual(kitchen.asked, { language: 'en-US', conversation: 'chat:7' });
  const hereIs = (surface: Fakes): void => { for (const each of both) each.say({ kind: 'heard-here', here: each === surface }); };
  const all = (...events: LiveTranscriptionEvent[]): void => { for (const each of both) each.say(...events); };
  const agent = (...events: TranscriptEvent[]): void => { for (const each of both) each.agent(...events); };
  hereIs(kitchen);
  all({ kind: 'speech-started', atMs: 0 }, { kind: 'partial', utteranceId: 'u', text: 'what is' });
  assert.equal(lounge.realtime.state().heard, 'what is', 'the words show on both');
  hereIs(lounge);
  all(final('What is left to do?'), { kind: 'speech-ended', atMs: 10 });
  hereIs(kitchen);
  await tick(20);
  assert.deepEqual([kitchen.sent, lounge.sent], [[], ['What is left to do?']]);
  assert.deepEqual([kitchen.phase, kitchen.realtime.state().heard, lounge.phase], ['listening', '', 'waiting']);
  agent(turnStart('What is left to do?'), text('a', 'Two tests. '), done());
  await tick(5);
  assert.deepEqual([kitchen.utterances.length, lounge.utterances.map(({ written }) => written.join('').trim())], [0, ['Two tests.']]);

  agent(turnStart('typed on a phone'), text('b', 'Done. '), done());
  await tick(5);
  assert.deepEqual([kitchen.utterances.length, lounge.utterances.length], [1, 1], 'a reply to what nobody said aloud is spoken where the person was last heard');

  all({ kind: 'speech-started', atMs: 900 }, final('Run them.', 1000), { kind: 'speech-ended', atMs: 1000 });
  await tick(20);
  assert.deepEqual([kitchen.sent, lounge.sent.length], [['Run them.'], 1]);
  kitchen.realtime.stop();
  assert.deepEqual([kitchen.phase, lounge.phase], ['off', 'listening'], 'stopping one leaves the other');
});

test('words that could not be sent leave the next reply to the surface the person is at', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.sendAnswer = { ok: false, message: 'The Host is unreachable.', retriable: true };
  fakes.say({ kind: 'speech-started', atMs: 0 }, final('Hello.'), { kind: 'speech-ended', atMs: 10 }, { kind: 'heard-here', here: false });
  await tick(20);
  assert.equal(fakes.realtime.state().problem, 'The Host is unreachable.');
  fakes.agent(turnStart('typed'), text('a', 'Hi. '), done());
  await tick(5);
  assert.equal(fakes.utterances.length, 0);
});

test('while the agent waits for the person\'s approval, nothing they say is sent or cancels its turn: the request is answered on screen, and real time carries on once it is', async () => {
  const fakes = new Fakes();
  await fakes.realtime.start();
  fakes.say({ kind: 'speech-started', atMs: 0 }, final('Run the tests.', 900), { kind: 'speech-ended', atMs: 900 });
  await tick(20);
  assert.deepEqual(fakes.sent, ['Run the tests.']);
  fakes.agent(turnStart('Run the tests.'), text('a', 'I need to run them first. ', false, 'I need to run them first. '));
  await tick();
  fakes.realtime.approval(true);
  assert.equal(fakes.phase, 'approval', 'the person is told the agent waits on them, on screen');
  fakes.say({ kind: 'speech-started', atMs: 2000 }, final('Yes, go ahead.', 2900), { kind: 'speech-ended', atMs: 2900 });
  await tick(20);
  assert.deepEqual(fakes.sent, ['Run the tests.'], 'a spoken yes answers nothing, and is no prompt either');
  assert.deepEqual([fakes.phase, fakes.realtime.state().heard, fakes.realtime.state().problem], ['approval', '', 'realtime.not_sent_approval']);
  fakes.realtime.approval(false);
  assert.deepEqual([fakes.phase, fakes.realtime.state().problem], ['waiting', null], 'answered on screen, real time carries on with the turn');
  fakes.agent(text('b', 'All pass.', false, 'All pass.'), done());
  await tick(40);
  fakes.utterances[0]!.hear({ kind: 'started' });
  fakes.utterances[0]!.hear({ kind: 'ended', reason: 'finished' });
  assert.equal(fakes.phase, 'listening');
  fakes.say({ kind: 'speech-started', atMs: 9000 }, final('Now push it.', 9900), { kind: 'speech-ended', atMs: 9900 });
  await tick(20);
  assert.deepEqual(fakes.sent, ['Run the tests.', 'Now push it.']);
});

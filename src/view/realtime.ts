import type { Failure, LiveTranscription, LiveTranscriptionEvent, Result, SpeechSynthesis, SpeechTranscription, TranscriptEvent, Unavailable, Utterance, UtteranceEvent } from '../../../application';
import { Speakable } from './speakable.ts';

// Where a real-time chat is: off; opening the microphone; listening for the person; hearing them speak; waiting
// for the agent's reply; speaking it; waiting while the agent waits for the person's approval, given on screen; or
// stopped by a failure it says.
export type RealtimePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'waiting' | 'speaking' | 'approval' | 'failed';

export interface RealtimeState {
  readonly phase: RealtimePhase;
  // What the person has said that is not sent yet, partials included.
  readonly heard: string;
  // Why listening or speaking does not work, as the platform said it; null when both do.
  readonly problem: string | null;
}

export interface RealtimeHost {
  readonly transcription: SpeechTranscription;
  readonly synthesis: SpeechSynthesis;
  readonly language: string;
  // What every surface talking in this chat calls its conversation, so that they hear as one.
  readonly conversation: string;
  // Sends what the person said as the next prompt, cancelling the agent's running turn first.
  send(text: string): Promise<Result<unknown>>;
  changed(state: RealtimeState): void;
  // Its words, for what it says to the person.
  t(token: string, values?: Record<string, string | number>): string;
}

// How long after a settled phrase, with no new speech, what was said goes: the transcriber has already waited
// for the person's pause, so this only lets a phrase cut in two join up.
export const SETTLE_MS = 250;

// How long the agent's text must stand still, at the end of a sentence, before what is held of it is spoken though
// nothing says the text is over. A judgement, not a measurement: how fast real models stream was not measured.
export const QUIET_MS = 700;

// A chat spoken in both directions. Each settled phrase the person says is sent as a prompt; each turn's reply
// is spoken as it streams. Speaking over the reply pauses it at once, as the platform does, and once the person's
// words settle the agent's turn is cancelled and they are sent: what was left of the reply is never spoken.
//
// While the agent waits for the person's approval, nothing they say is sent: a spoken yes to a command they have not seen
// is no choice, and words sent then would cancel the turn, and the request with it. The request is answered on
// screen, and talk carries on once it is.
//
// Several surfaces may talk in one chat. Each hears the same words, wherever the person said them; the surface they were
// heard at sends them, and speaks the reply to them even if the person has walked on.
export class Realtime {
  private phase: RealtimePhase = 'off';
  private problem: string | null = null;
  private live: LiveTranscription | null = null;
  private committed = '';
  private partial = '';
  private speaking = false;
  private startedAt = 0;
  private settleTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private generation = 0;
  private turn: SpokenTurn | null = null;
  private replyExpected = false;
  private here = true;
  private heardHere = true;
  // Who speaks the next reply: the surface that sent what it answers, or, of one nobody said aloud, the one the person
  // was last heard at.
  private replyIs: 'mine' | 'elsewhere' | 'unsaid' = 'unsaid';
  // Whether the agent waits for the person's approval.
  private waitingApproval = false;

  private readonly host: RealtimeHost;
  private readonly settleMs: number;
  private readonly quietMs: number;

  constructor(host: RealtimeHost, settleMs = SETTLE_MS, quietMs = QUIET_MS) {
    this.host = host;
    this.settleMs = settleMs;
    this.quietMs = quietMs;
  }

  get on(): boolean {
    return this.phase !== 'off' && this.phase !== 'failed';
  }

  state(): RealtimeState {
    return { phase: this.phase, heard: `${this.committed} ${this.partial}`.trim(), problem: this.problem };
  }

  async start(): Promise<void> {
    if (this.on) return;
    const generation = ++this.generation;
    this.problem = null;
    this.here = true;
    this.heardHere = true;
    this.replyIs = 'unsaid';
    this.set('starting');
    const live = await this.host.transcription.live({ language: this.host.language, conversation: this.host.conversation }, (event) => {
      if (generation === this.generation) this.heard(event);
    });
    if (generation !== this.generation) {
      if (live.ok) live.value.cancel();
      return;
    }
    if (!live.ok) {
      this.problem = this.host.t('realtime.no_listening', { reason: live.message });
      this.set('failed');
      return;
    }
    this.live = live.value;
    this.set(this.waitingApproval ? 'approval' : 'listening');
  }

  // The agent waits for the person's approval, or no longer does.
  approval(waiting: boolean): void {
    if (waiting === this.waitingApproval) return;
    this.waitingApproval = waiting;
    if (!this.on) return;
    // Words heard but not sent yet are not sent now either.
    if (waiting) {
      clearTimeout(this.settleTimer);
      if (!this.speaking) this.settleSoon();
      return;
    }
    if (this.phase === 'hearing') return;
    this.problem = null;
    this.set(this.turnBusy() || this.turn?.playing === true ? this.phaseOfTurn() : 'listening');
  }

  stop(): void {
    this.generation += 1;
    clearTimeout(this.settleTimer);
    this.live?.cancel();
    this.live = null;
    this.turn?.silence();
    this.turn = null;
    this.committed = '';
    this.partial = '';
    this.speaking = false;
    this.replyExpected = false;
    this.problem = null;
    this.set('off');
  }

  // What the agent's transcript streams: a turn's text is spoken, from its start to its done. Agents do not say when a
  // text is over, only go on to something else, and its last event comes with that; so anything that is not more of the
  // text ends it, but the usage and the mode, which may be told in the middle of a sentence.
  agent(event: TranscriptEvent): void {
    if (!this.on) return;
    if (event.type === 'turn_start') {
      this.turn?.silence();
      const speaks = this.replyIs === 'mine' || (this.replyIs === 'unsaid' && this.here);
      this.replyIs = 'unsaid';
      this.turn = speaks ? new SpokenTurn(this.host, this.quietMs, (event) => this.uttered(event)) : null;
      this.replyExpected = false;
      if (!this.speaking) this.set(this.waitingApproval ? 'approval' : speaks ? 'waiting' : 'listening');
    } else if (event.type === 'text' && this.turn !== null) {
      this.turn.text(event.id, event.delta, event.partial ? null : event.text);
    } else if (event.type === 'done' && this.turn !== null) {
      const turn = this.turn;
      turn.end();
      if (!turn.opened && !this.speaking && !this.replyExpected) this.set('listening');
    } else if (event.type !== 'usage' && event.type !== 'mode') {
      this.turn?.finishText();
    }
  }

  private heard(event: LiveTranscriptionEvent): void {
    if (event.kind === 'heard-here') {
      this.here = event.here;
    } else if (event.kind === 'speech-started') {
      clearTimeout(this.settleTimer);
      this.speaking = true;
      this.startedAt = event.atMs;
      this.set('hearing');
    } else if (event.kind === 'partial') {
      this.partial = worthSaying(event.text) ? event.text.trim() : '';
      this.changed();
    } else if (event.kind === 'final') {
      this.partial = '';
      if (worthSaying(event.text)) {
        this.committed = `${this.committed} ${event.text.trim()}`.trim();
        this.heardHere = this.here;
      }
      // The person went on speaking before these words were settled, so they go with what is being said now.
      if (this.speaking && event.endMs <= this.startedAt) {
        this.changed();
        return;
      }
      this.speaking = false;
      this.settleSoon();
    } else if (event.kind === 'speech-ended') {
      this.speaking = false;
      this.settleSoon();
    } else if (event.kind === 'turn-ended') {
      clearTimeout(this.settleTimer);
      void this.sendHeard();
    } else if (event.kind === 'ended') {
      this.live = null;
      if (event.reason === 'stopped') return;
      const reason = event.reason === 'failed' ? event.failure.message : this.host.t('realtime.mic_taken');
      this.stop();
      this.problem = this.host.t('realtime.stopped_listening', { reason });
      this.set('failed');
    }
  }

  private settleSoon(): void {
    clearTimeout(this.settleTimer);
    if (this.waitingApproval) {
      if (this.committed !== '') this.problem = this.host.t('realtime.not_sent_approval');
      this.committed = '';
      this.partial = '';
      this.set('approval');
      return;
    }
    if (this.committed === '') {
      this.set(this.turnBusy() || this.turn?.playing === true ? this.phaseOfTurn() : 'listening');
      return;
    }
    if (this.live?.judgesTurns !== true) this.settleTimer = setTimeout(() => void this.sendHeard(), this.settleMs);
    this.changed();
  }

  private async sendHeard(): Promise<void> {
    if (this.waitingApproval) return this.settleSoon();
    const text = this.committed;
    if (text === '' || !this.on) return;
    this.committed = '';
    this.partial = '';
    this.turn?.silence();
    this.turn = null;
    this.replyIs = this.heardHere ? 'mine' : 'elsewhere';
    if (!this.heardHere) return this.set('listening');
    this.replyExpected = true;
    this.set('waiting');
    const generation = this.generation;
    const sent = await this.host.send(text);
    if (generation !== this.generation) return;
    if (!sent.ok) {
      this.replyExpected = false;
      this.replyIs = 'unsaid';
      this.problem = sent.message;
      this.set('listening');
    }
  }

  private uttered(event: UtteranceEvent): void {
    if (event.kind === 'started') {
      this.problem = null;
      if (this.phase !== 'hearing' && this.phase !== 'approval') this.set('speaking');
    } else if (event.kind === 'ended') {
      if (event.reason === 'failed') this.speechProblem(event.failure);
      const turnOver = this.turn === null || this.turn.ended;
      if (this.phase === 'speaking' || (this.phase === 'waiting' && turnOver && !this.replyExpected)) this.set(turnOver ? 'listening' : 'waiting');
    }
  }

  private speechProblem(failure: Failure | Unavailable): void {
    this.problem = this.host.t('realtime.no_speaking', { reason: failure.message });
    this.changed();
  }

  private turnBusy(): boolean {
    return this.replyExpected || (this.turn !== null && !this.turn.ended);
  }

  private phaseOfTurn(): RealtimePhase {
    return this.turn?.playing === true ? 'speaking' : 'waiting';
  }

  private set(phase: RealtimePhase): void {
    this.phase = phase;
    this.changed();
  }

  private changed(): void {
    this.host.changed(this.state());
  }
}

// One turn's reply, spoken as one interruptible utterance opened at its first words. Writes go in order without
// waiting on each other; once silenced, nothing more of it is said. The synthesizer holds a sentence until it is whole,
// so it is told to speak what it holds each time the agent's text ends or stands still at a sentence's end.
class SpokenTurn {
  private readonly speakable = new Speakable();
  private readonly seen = new Map<string, number>();
  private lastId: string | null = null;
  private utterance: Promise<Utterance | null> | null = null;
  private silenced = false;
  private refused = false;
  // Whether anything was written since the synthesizer was last told to speak what it holds.
  private unflushed = false;
  private quietTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  ended = false;
  playing = false;

  private readonly host: RealtimeHost;
  private readonly quietMs: number;
  private readonly heard: (event: UtteranceEvent) => void;

  constructor(host: RealtimeHost, quietMs: number, heard: (event: UtteranceEvent) => void) {
    this.host = host;
    this.quietMs = quietMs;
    this.heard = heard;
  }

  get opened(): boolean {
    return this.utterance !== null && !this.refused;
  }

  text(id: string, delta: string, full: string | null): void {
    if (this.ended) return;
    if (id !== this.lastId) this.finishText();
    this.lastId = id;
    const before = this.seen.get(id) ?? 0;
    const piece = full !== null && full.length >= before ? full.slice(before) : delta;
    this.seen.set(id, before + piece.length);
    this.say(this.speakable.push(piece));
    if (full !== null) this.finishText();
    else this.waitForQuiet();
  }

  // The text is over: all that is held of it is spoken now, not when the agent next writes.
  finishText(): void {
    if (this.ended) return;
    clearTimeout(this.quietTimer);
    this.say(this.speakable.end());
    this.flush();
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.quietTimer);
    this.say(this.speakable.end());
    void this.utterance?.then((utterance) => utterance?.end());
  }

  silence(): void {
    this.silenced = true;
    this.ended = true;
    clearTimeout(this.quietTimer);
    void this.utterance?.then((utterance) => utterance?.cancel());
  }

  private waitForQuiet(): void {
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      const held = this.speakable.release();
      if (held === null) return;
      // The space keeps what comes next from being written against it.
      this.say(`${held} `);
      this.flush();
    }, this.quietMs);
  }

  private flush(): void {
    if (!this.unflushed) return;
    this.unflushed = false;
    void this.utterance?.then((utterance) => (utterance === null || this.silenced ? undefined : utterance.flush()));
  }

  private say(text: string): void {
    if (this.silenced || text.trim() === '') return;
    this.unflushed = true;
    if (this.utterance === null) this.utterance = this.open();
    void this.utterance.then((utterance) => (utterance === null || this.silenced ? undefined : utterance.write(text)));
  }

  private async open(): Promise<Utterance | null> {
    const opened = await this.host.synthesis.speak({ language: this.host.language, interruptible: true }, (event) => {
      if (this.silenced) return;
      if (event.kind === 'started') this.playing = true;
      if (event.kind === 'ended') this.playing = false;
      this.heard(event);
    });
    if (!opened.ok) {
      this.silenced = true;
      this.refused = true;
      this.heard({ kind: 'ended', reason: 'failed', failure: opened });
      return null;
    }
    if (this.silenced) {
      opened.value.cancel();
      return null;
    }
    return opened.value;
  }
}

// How a transcriber marks a sound that is not speech: "[BLANK_AUDIO]", "(wind blowing)", "*sigh*" or "♪", and, where
// it stopped in the middle of one, "(beep".
const MARKED_SOUND = /\[[^\]]*(?:\]|$)|\([^)]*(?:\)|$)|\*(?=\S)[^*]*(?:\*|$)|[♪♫][^♪♫]*(?:[♪♫]|$)/gu;

function worthSaying(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text.replace(MARKED_SOUND, ' '));
}

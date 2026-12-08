import type { Failure, LiveTranscription, LiveTranscriptionEvent, Result, SpeechSynthesis, SpeechTranscription, TranscriptEvent, Unavailable, Utterance, UtteranceEvent } from '../../../application';
import { Speakable } from './speakable.ts';

// Where a real-time chat is: off; opening the microphone; listening for the person; hearing them speak; waiting
// for the agent's reply; speaking it; or stopped by a failure it says.
export type RealtimePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'waiting' | 'speaking' | 'failed';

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
  // Sends what the person said as the next prompt, cancelling the agent's running turn first.
  send(text: string): Promise<Result<unknown>>;
  changed(state: RealtimeState): void;
  // Its words, for what it says to the person.
  t(token: string, values?: Record<string, string | number>): string;
}

// How long after a settled phrase, with no new speech, what was said goes: the transcriber has already waited
// for the person's pause, so this only lets a phrase cut in two join up.
export const SETTLE_MS = 250;

// A chat spoken in both directions. Each settled phrase the person says is sent as a prompt; each turn's reply
// is spoken as it streams. Speaking over the reply pauses it at once, as the platform does, and once the person's
// words settle the agent's turn is cancelled and they are sent: what was left of the reply is never spoken.
export class Realtime {
  private phase: RealtimePhase = 'off';
  private problem: string | null = null;
  private live: LiveTranscription | null = null;
  private committed = '';
  private partial = '';
  private speaking = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private generation = 0;
  private turn: SpokenTurn | null = null;
  private replyExpected = false;

  private readonly host: RealtimeHost;
  private readonly settleMs: number;

  constructor(host: RealtimeHost, settleMs = SETTLE_MS) {
    this.host = host;
    this.settleMs = settleMs;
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
    this.set('starting');
    const live = await this.host.transcription.live({ language: this.host.language }, (event) => {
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
    this.set('listening');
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

  // What the agent's transcript streams: a turn's text is spoken, from its start to its done.
  agent(event: TranscriptEvent): void {
    if (!this.on) return;
    if (event.type === 'turn_start') {
      this.turn?.silence();
      this.turn = new SpokenTurn(this.host, (event) => this.uttered(event));
      this.replyExpected = false;
      if (!this.speaking) this.set('waiting');
    } else if (event.type === 'text' && this.turn !== null) {
      this.turn.text(event.id, event.delta, event.partial ? null : event.text);
    } else if (event.type === 'done' && this.turn !== null) {
      const turn = this.turn;
      turn.end();
      if (!turn.opened && !this.speaking && !this.replyExpected) this.set('listening');
    }
  }

  private heard(event: LiveTranscriptionEvent): void {
    if (event.kind === 'speech-started') {
      clearTimeout(this.settleTimer);
      this.speaking = true;
      this.set('hearing');
    } else if (event.kind === 'partial') {
      this.partial = event.text.trim();
      this.changed();
    } else if (event.kind === 'final') {
      this.partial = '';
      if (worthSaying(event.text)) this.committed = `${this.committed} ${event.text.trim()}`.trim();
      this.speaking = false;
      this.settleSoon();
    } else if (event.kind === 'speech-ended') {
      this.speaking = false;
      this.changed();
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
    if (this.live?.judgesTurns === true) {
      this.changed();
      return;
    }
    this.settleTimer = setTimeout(() => void this.sendHeard(), this.settleMs);
    if (this.committed === '') this.set(this.turnBusy() ? this.phaseOfTurn() : 'listening');
    else this.changed();
  }

  private async sendHeard(): Promise<void> {
    const text = this.committed;
    if (text === '' || !this.on) return;
    this.committed = '';
    this.partial = '';
    this.turn?.silence();
    this.turn = null;
    this.replyExpected = true;
    this.set('waiting');
    const generation = this.generation;
    const sent = await this.host.send(text);
    if (generation !== this.generation) return;
    if (!sent.ok) {
      this.replyExpected = false;
      this.problem = sent.message;
      this.set('listening');
    }
  }

  private uttered(event: UtteranceEvent): void {
    if (event.kind === 'started') {
      this.problem = null;
      if (this.phase !== 'hearing') this.set('speaking');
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
// waiting on each other; once silenced, nothing more of it is said.
class SpokenTurn {
  private readonly speakable = new Speakable();
  private readonly seen = new Map<string, number>();
  private lastId: string | null = null;
  private utterance: Promise<Utterance | null> | null = null;
  private silenced = false;
  private refused = false;
  ended = false;
  playing = false;

  private readonly host: RealtimeHost;
  private readonly heard: (event: UtteranceEvent) => void;

  constructor(host: RealtimeHost, heard: (event: UtteranceEvent) => void) {
    this.host = host;
    this.heard = heard;
  }

  get opened(): boolean {
    return this.utterance !== null && !this.refused;
  }

  text(id: string, delta: string, full: string | null): void {
    const before = this.seen.get(id) ?? 0;
    const piece = full !== null && full.length >= before ? full.slice(before) : delta;
    this.seen.set(id, before + piece.length);
    const joined = this.lastId !== null && this.lastId !== id ? `\n${piece}` : piece;
    this.lastId = id;
    this.say(this.speakable.push(joined));
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.say(this.speakable.end());
    void this.utterance?.then((utterance) => utterance?.end());
  }

  silence(): void {
    this.silenced = true;
    this.ended = true;
    void this.utterance?.then((utterance) => utterance?.cancel());
  }

  private say(text: string): void {
    if (this.silenced || text.trim() === '') return;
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

// Words, not a transcriber's mark for silence or noise such as "[BLANK_AUDIO]" or "(wind blowing)".
function worthSaying(text: string): boolean {
  const trimmed = text.trim();
  if (/^[[(].*[\])]$/.test(trimmed)) return false;
  return /\p{L}|\p{N}/u.test(trimmed);
}

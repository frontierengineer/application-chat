import type {
  AttachmentPart,
  AvailableModelVersion,
  Field,
  PermissionEvent,
  PermissionMode,
  PermissionRequest,
  Result,
  Session,
  SpeechSynthesis,
  SpeechTranscription,
  Subscription,
  SessionMode,
  ToastInput,
  TranscriptEvent,
  TurnEvent,
  TurnFinishedEvent,
  SurfaceContext,
} from '../../../application';
import { type Placed, placeOf } from '../link.ts';
import { type ChatPrompt, type ChatRecord, isPermissionMode, keptUsage, offeredModes, promptText, startsAfresh } from '../shared.ts';
import { withoutSpoken } from '../spoken.ts';
import { failedToast, failure } from '../text.ts';
import { type Attachment, asText, attachmentUri, buildPrompt } from '../attachments.ts';
import { attachmentsOf, drawChips, takeFiles } from './attaching.ts';
import { stateBadge, stateOf, type State } from './app.ts';
import { ds, h, icon, info, say } from './dom.ts';
import type { ViewEnvironment } from './environment.ts';
import { modelPicker, showStars, withoutStars } from './models.ts';
import { clock } from './format.ts';
import { Realtime, type RealtimeState } from './realtime.ts';
import { KnownUsage } from './usage.ts';

// The Design System's frontier-transcript, as this view holds it: it draws every event it is fed, and each request of
// the agent that waits on the person, with a button for each of its options.
interface TranscriptElement extends HTMLElement {
  apply(events: TranscriptEvent | readonly TranscriptEvent[]): void;
  replay(history: readonly TranscriptEvent[]): void;
  labels: Record<string, string>;
  modes: readonly SessionMode[];
  permissions: readonly TranscriptPermission[];
}

interface TranscriptPermission {
  readonly requestId: string;
  readonly callId: string;
  readonly title: string;
  readonly toolKind: PermissionRequest['toolKind'];
  readonly options: readonly { readonly optionId: string; readonly name: string; readonly kind: PermissionRequest['options'][number]['kind'] }[];
}

// How long after its transcript was lost a chat follows it again: about when Frontier follows again by itself.
const FOLLOW_AGAIN_MS = 2000;

// Every word the transcript draws, each a token of translations.json: copyMessage is transcript.copy_message.
const TRANSCRIPT_LABELS = [
  'you', 'agent', 'thought', 'thinking', 'working', 'copy', 'copied', 'copyMessage', 'input', 'output', 'raw', 'locations', 'plan',
  'mode', 'modeChanged', 'context', 'created', 'noOutput', 'seconds', 'pending', 'in_progress', 'completed', 'failed',
  'cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'turnFailed', 'error', 'warning', 'diffApproximate', 'image', 'audio',
  'kind_read', 'kind_edit', 'kind_delete', 'kind_move', 'kind_search', 'kind_execute', 'kind_think', 'kind_fetch', 'kind_switch_mode', 'kind_other',
  'info_thought', 'info_tool', 'info_raw', 'info_copy', 'info_copyMessage', 'info_location', 'info_link', 'info_attachment',
  'info_attachmentText', 'info_mode', 'info_usage',
  'permission', 'permissionCommand', 'waitingApproval', 'info_permission',
] as const;

export function transcriptLabels(t: (token: string) => string): Record<string, string> {
  return Object.fromEntries(TRANSCRIPT_LABELS.map((name) => [name, t(`transcript.${name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`)]));
}

export interface ChatHandle {
  key: string;
  record: ChatRecord | null;
  title(): string;
  runtimeId: string;
  workerId: string;
  meta(): string;
  session(): Session | null;
  models(): { label: string; versions: AvailableModelVersion[] }[];
  // The permission modes its runtime offers.
  permissionModes(): readonly PermissionMode[];
  // Keeps a permission mode its session was set to, so a chat resumed on a fresh session starts in it; null where
  // nothing keeps one, as for a session no chat runs.
  keepPermissionMode: ((mode: PermissionMode) => Promise<Result>) | null;
  // spoken when the person said it in real time, so the agent is told its reply is read aloud.
  prompt(prompt: ChatPrompt, spoken: boolean): Promise<Result<{ turnId: string | null; queued: boolean }>>;
  end(): Promise<Result>;
  resume: (() => Promise<Result>) | null;
  rename: ((title: string) => Promise<Result>) | null;
  remove: (() => Promise<Result>) | null;
}

export interface ConversationHost extends ViewEnvironment {
  layout: 'wide' | 'compact';
  back(): void;
  newChat(): void;
  // The prompt a chat was started with, shown at once until the transcript holds it, and the files it went with.
  pending(key: string): string | null;
  pendingFiles(key: string): readonly Attachment[];
  settled(key: string): void;
  runtimeTitle(runtimeId: string): string;
  workerTitle(workerId: string): string;
  draft(key: string): string;
  saveDraft(key: string, text: string): void;
  promptName(title: string, value: string): Promise<string | null>;
  // Whether a chat fills the view's width or keeps a reading column, as this Surface last chose.
  width(): Width;
  setWidth(width: Width): void;
  confirm(title: string, message: string, label: string): Promise<boolean>;
  toast(toast: ToastInput): void;
  // Opens a file the agent named, beside the chat: in the person's File Editor for it, or in Chat's File panel.
  openFile(session: Session, file: Placed): Promise<Result<unknown>>;
  // The Surface's microphone and speaker, through the transcriber and synthesizer the person set as main.
  speech: { transcription: SpeechTranscription; synthesis: SpeechSynthesis };
  // The requests the chat's agent holds changed, as this view hears them a few seconds before the Host's record counts them.
  waitingChanged(): void;
  // The person's starred models are kept through it.
  context: Pick<SurfaceContext, 'runtimes'>;
}

export type Width = 'column' | 'fill';

// A file of a prompt not yet in the agent's transcript, as the transcript draws a file attached to a turn.
function shownPart(file: Attachment): AttachmentPart {
  if (file.type.startsWith('image/')) return { type: 'image', data: file.data, mimeType: file.type, uri: null };
  if (file.type.startsWith('audio/')) return { type: 'audio', data: file.data, mimeType: file.type };
  const text = asText(file);
  const uri = attachmentUri(file.name);
  if (text !== null) return { type: 'resource_text', uri, text, mimeType: file.type || 'text/plain' };
  return { type: 'resource_blob', uri, blob: file.data, mimeType: file.type || 'application/octet-stream' };
}

type Notice = { tone: 'info' | 'warning' | 'danger'; title: string; text: string; action?: { label: string; said: string; run: () => void } } | null;

export class Conversation {
  readonly element: HTMLElement;
  private handle: ChatHandle;
  private readonly host: ConversationHost;
  private subscriptions: Subscription[] = [];
  // undefined until the first bind, so a chat with no session yet is drawn too.
  private boundSessionId: string | null | undefined = undefined;
  // The last session this view was bound to, which keeps its files once it is ended.
  private lastSession: Session | null = null;
  private replayUnavailable = false;
  // History answered unavailable once; a second answer with no turn running means the agent cannot replay.
  private replayDoubted = false;
  private wasActive = false;
  private historyProblem: string | null = null;
  private lastFinished: TurnFinishedEvent | null = null;
  private queued: { turnId: string; text: string } | null = null;
  // The agent's requests that wait on the person, oldest first.
  private requests: PermissionRequest[] = [];
  // Whether the session's requests were heard since the view began to follow it; until then the Host's record counts them.
  private permissionsHeard = false;
  private attachments: Attachment[] = [];
  // Whether the first prompt the agent did not take is back in the composer.
  private unsentTaken = false;
  // The files the chips show, by name and size.
  private chipsDrawn = '';
  private ticker = 0;
  private reloadTimer = 0;
  private followTimer = 0;
  private sending = false;
  private disposed = false;

  private readonly titleElement = h('h2', {});
  private readonly badges = ds('frontier-row', { wrap: true, gap: '2' });
  private readonly metaElement = h('small', { class: 'meta' });
  private readonly menuSlot = h('span', {});
  private readonly controls = ds('frontier-row', { gap: '2', class: 'controls' }, this.menuSlot);
  private menu: HTMLElement | null = null;
  private menuItems = '';
  private choicesSignature = '';
  private modelSelect: HTMLSelectElement | null = null;
  private modesSignature = '[]';
  private readonly notices = h('div', { class: 'notices' });
  private readonly scroller = ds('frontier-scroll', { role: 'region', tabindex: '0' });
  private readonly transcript = ds('frontier-transcript', {}) as TranscriptElement;
  private readonly empty: HTMLElement;
  private readonly column = ds('frontier-stack', { class: 'transcript', padding: '5', gap: '4' });
  // The prompt a chat was started with, drawn as its turn until the agent's own transcript holds it.
  private shownPrompt: string | null = null;
  // Whether files were drawn with that prompt: they stand for the agent's own, which follow its turn's start.
  private filesShown = false;
  private fed = false;
  private readonly usage = new KnownUsage();
  // The conversation the usage is of, by the agent's own id, or the session's where the agent had given none.
  private usageOf: string | null = null;
  // What the chat's record kept of the usage when this view last looked, as JSON.
  private recordedUsage = 'null';
  private lastEventAt = 0;
  private stuck = true;
  private readonly jump = h('button', { type: 'button', class: 'jump', 'data-size': 'small', hidden: true });
  private readonly textarea = h('textarea', { rows: '2' });
  private readonly chips = ds('frontier-row', { wrap: true, gap: '2', class: 'chips' });
  private readonly choices = ds('frontier-row', { wrap: true, gap: '2' });
  private readonly status = h('span', { class: 'status', 'aria-live': 'polite' });
  // Said while the agent starts, one element throughout, so a step written meanwhile neither starts it over nor says it again.
  private readonly startingStatus = h('span', { class: 'starting' });
  private readonly sendButton = h('button', { type: 'submit', 'data-variant': 'primary' });
  private readonly stopButton = h('button', { type: 'button', 'data-variant': 'outline' });
  private readonly attachButton = h('button', { type: 'button', 'data-variant': 'ghost' });
  private readonly realtimeButton = h('button', { type: 'button', 'data-variant': 'ghost', 'aria-pressed': 'false', class: 'realtime-toggle' });
  private readonly realtimeStatus = h('p', { class: 'realtime-status', 'aria-live': 'polite', hidden: true });
  private readonly realtime: Realtime;
  private readonly fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden', tabindex: '-1' });
  private readonly problem = h('p', { class: 'problem', 'data-tone': 'danger', role: 'alert' });
  private readonly composer: HTMLFormElement;

  constructor(host: ConversationHost, handle: ChatHandle) {
    this.host = host;
    this.handle = handle;
    const t = host.t;
    this.jump.append(icon('down'), t('conversation.jump'));
    say(this.jump, t('conversation.jump'), t('info.jump'));
    say(this.textarea, t('composer.label'), t('info.composer'));
    say(this.stopButton, t('composer.stop'), t('info.stop'));
    say(this.attachButton, t('composer.attach_label'), t('info.attach'));
    say(this.fileInput, t('composer.attach_label'), t('info.attach'));
    say(this.scroller, t('conversation.transcript'), t('info.transcript'));
    this.textarea.setAttribute('aria-label', t('composer.label'));
    this.textarea.placeholder = t('composer.placeholder');
    this.textarea.setAttribute('aria-description', t('info.composer'));
    this.sendButton.setAttribute('aria-label', t('composer.send'));
    this.sendButton.append(icon('send'));
    this.stopButton.append(icon('stop'), t('composer.stop'));
    this.attachButton.setAttribute('aria-label', t('composer.attach_label'));
    this.attachButton.append(icon('attach'));
    this.realtimeButton.setAttribute('aria-label', t('realtime.label'));
    this.realtimeButton.append(icon('voice'));
    say(this.realtimeButton, t('realtime.label'), t('info.realtime'));
    this.realtime = new Realtime({
      transcription: host.speech.transcription,
      synthesis: host.speech.synthesis,
      language: host.language,
      conversation: `chat:${handle.key}`,
      t: host.t,
      send: (text) => this.sendSpoken(text),
      changed: (state) => this.drawRealtime(state),
    });
    this.scroller.setAttribute('aria-label', t('conversation.transcript'));
    this.transcript.setAttribute('label', t('conversation.transcript'));
    this.transcript.labels = transcriptLabels(t);
    this.empty = ds('frontier-empty', {}, icon('chat'), h('h2', {}, t('conversation.empty_heading')));
    this.startingStatus.append(h('progress', { 'aria-label': t('composer.starting_label') }), t('composer.starting_hint'));
    this.composer = h('form', { 'aria-label': t('composer.form') },
      ds('frontier-card', { class: 'composer' },
        ds('frontier-stack', { gap: '2' },
          this.chips,
          this.realtimeStatus,
          this.textarea,
          ds('frontier-row', { gap: '2' }, this.choices, this.status, ds('frontier-spacer'), this.realtimeButton, this.attachButton, this.fileInput, this.stopButton, this.sendButton),
        ),
      ),
      h('div', { class: 'below-composer' }, this.problem),
    );
    this.element = h('main', { class: 'main', 'aria-label': handle.title() },
      ds('frontier-stack', { fill: true, gap: '0' },
        ds('frontier-row', { class: 'conversation-header', padding: '4', gap: '3', align: 'start' },
          host.layout === 'compact' ? h('button', { type: 'button', 'data-variant': 'ghost', 'aria-label': t('conversation.back'), ...info(t('conversation.back'), t('info.back')), onclick: () => host.back() }, icon('back')) : null,
          ds('frontier-stack', { gap: '1', class: 'titles' }, this.titleElement, this.badges),
          this.controls,
          host.layout === 'wide' ? h('button', { type: 'button', 'data-variant': 'ghost', 'aria-label': t('list.new'), 'aria-description': t('info.new'), ...info(t('list.new'), t('info.new')), onclick: () => host.newChat() }, icon('plus')) : null,
        ),
        this.notices,
        this.scroller,
        this.composer,
      ),
    );
    this.element.dataset.width = host.width();
    this.column.append(this.empty, this.transcript, this.jump);
    this.scroller.append(this.column);
    this.wire();
    this.drawPending();
    this.textarea.value = host.draft(handle.key);
    this.autosize();
    this.update(handle);
  }

  private wire(): void {
    this.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    this.textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.textarea.addEventListener('input', () => {
      this.autosize();
      this.host.saveDraft(this.handle.key, this.textarea.value);
    });
    takeFiles(this.composer, this.textarea, (files) => void this.addFiles(files));
    this.attachButton.addEventListener('click', () => this.fileInput.click());
    this.realtimeButton.addEventListener('click', () => {
      if (this.realtime.on) this.realtime.stop();
      else void this.realtime.start();
    });
    this.fileInput.addEventListener('change', () => {
      void this.addFiles([...(this.fileInput.files ?? [])]);
      this.fileInput.value = '';
    });
    this.stopButton.addEventListener('click', () => void this.stop());
    this.jump.addEventListener('click', () => this.scrollToEnd());
    this.scroller.addEventListener('scroll', () => {
      this.stuck = this.nearEnd();
      this.jump.hidden = this.stuck;
    });
    // The transcript draws on the next frame: a view that followed the end keeps following it as it grows.
    new ResizeObserver(() => {
      if (this.stuck) this.scrollToEnd();
      else if (this.fed) this.jump.hidden = false;
    }).observe(this.transcript);
    this.transcript.addEventListener('frontier-copy', (event) => void this.host.copy((event as CustomEvent<{ text: string }>).detail.text));
    this.transcript.addEventListener('frontier-link', (event) => {
      window.open((event as CustomEvent<{ href: string }>).detail.href, '_blank', 'noopener,noreferrer');
    });
    this.transcript.addEventListener('frontier-open', (event) => {
      const { path, line } = (event as CustomEvent<{ path: string; line: number | null }>).detail;
      void this.openFile(path, line);
    });
    this.transcript.addEventListener('frontier-permission', (event) => {
      const { requestId, optionId } = (event as CustomEvent<{ requestId: string; optionId: string }>).detail;
      void this.answer(requestId, optionId);
    });
  }

  focus(): void {
    this.textarea.focus();
  }

  update(handle: ChatHandle): void {
    this.handle = handle;
    const session = handle.session();
    const active = session?.isActive() ?? false;
    this.takeUsage(session);
    if ((session?.id ?? null) !== this.boundSessionId) this.bind(session);
    // An agent that opens again, as after its worker restarts, can replay what it could not while closed.
    else if (session && active && !this.wasActive && (this.replayUnavailable || this.historyProblem !== null || this.replayDoubted)) void this.loadHistory(session);
    this.wasActive = active;
    this.takeUnsent();
    this.drawHeader();
    this.drawNotices();
    this.drawComposer();
  }

  // A first prompt its agent did not take comes back to the composer, once: its words where the person has written
  // none, the files this view still holds, and why nothing was sent. The turn shown for it goes, as none was sent.
  private takeUnsent(): void {
    const unsent = this.handle.record?.unsent ?? null;
    if (unsent === null || this.unsentTaken || this.handle.record?.starting) return;
    this.unsentTaken = true;
    const t = this.host.t;
    this.attachments.push(...this.host.pendingFiles(this.handle.key));
    this.host.settled(this.handle.key);
    if (this.textarea.value.trim() === '') {
      this.textarea.value = unsent.prompt;
      this.host.saveDraft(this.handle.key, unsent.prompt);
      this.autosize();
    }
    // One whose start was lost comes back with no file refused: the chat's notice says why it was not sent.
    if (unsent.refused.length > 0) this.problem.textContent = t('composer.refused', { kinds: unsent.kinds.map((kind) => t(`composer.kind_${kind}`)).join(', '), names: unsent.refused.join(', ') });
    if (this.shownPrompt !== null && !this.fed) this.transcript.replay(this.usage.history([]));
    this.drawPending();
  }

  dispose(): void {
    this.disposed = true;
    this.realtime.stop();
    for (const subscription of this.subscriptions) subscription.unsubscribe();
    this.subscriptions = [];
    window.clearInterval(this.ticker);
    window.clearTimeout(this.reloadTimer);
    window.clearTimeout(this.followTimer);
  }

  private bind(session: Session | null): void {
    for (const subscription of this.subscriptions) subscription.unsubscribe();
    this.subscriptions = [];
    window.clearTimeout(this.followTimer);
    this.boundSessionId = session?.id ?? null;
    if (session) this.lastSession = session;
    this.lastFinished = null;
    this.queued = null;
    this.requests = [];
    this.permissionsHeard = false;
    this.drawPermissions();
    if (!session) return;
    this.follow(session);
    this.subscriptions.push(session.watchTurns((event) => this.onTurn(event)));
    this.subscriptions.push(session.watchPermissions((event) => this.onPermission(session.id, event)));
    void this.loadHistory(session);
  }

  // The transcript as it is written. One lost as a connection dropped is followed again a moment on, and the history
  // read again for what was written meanwhile; one lost for good, as with its session, is left.
  private follow(session: Session): void {
    const following = session.transcript.follow((event) => this.onEvent(event));
    this.subscriptions.push(following);
    following.onLost?.((failure) => {
      this.subscriptions = this.subscriptions.filter((each) => each !== following);
      if (this.disposed || session.id !== this.boundSessionId || !failure.retriable) return;
      window.clearTimeout(this.followTimer);
      this.followTimer = window.setTimeout(() => {
        const live = this.handle.session();
        if (this.disposed || live === null || live.id !== this.boundSessionId) return;
        this.follow(live);
        void this.loadHistory(live);
      }, FOLLOW_AGAIN_MS);
    });
  }

  // A request asked, handed over again as the view follows the session anew, or settled: answered here or elsewhere,
  // allowed as the mode became Allow everything, cancelled with its turn, or gone with the agent.
  private onPermission(sessionId: string, event: PermissionEvent): void {
    if (sessionId !== this.boundSessionId) return;
    this.permissionsHeard = true;
    if (event.type === 'permission.asked') {
      if (this.requests.some((request) => request.requestId === event.request.requestId)) return;
      this.requests = [...this.requests, event.request].sort((one, other) => one.askedAt - other.askedAt);
    } else {
      if (!this.requests.some((request) => request.requestId === event.requestId)) return;
      this.requests = this.requests.filter((request) => request.requestId !== event.requestId);
    }
    this.drawPermissions();
    this.drawHeader();
    this.host.waitingChanged();
  }

  // How many requests the session's agent holds, as this view heard them; null for another session, or before any was heard.
  waiting(sessionId: string): number | null {
    return sessionId === this.boundSessionId && this.permissionsHeard ? this.requests.length : null;
  }

  private state(session: Session | null): State {
    return stateOf(session, this.handle.record, this.host.t, session ? this.waiting(session.id) : null);
  }

  // The requests drawn in the transcript, each set afresh so the Design System takes its buttons up again, and real time
  // told whether the agent waits on the person, as it takes no spoken answer.
  private drawPermissions(): void {
    this.transcript.permissions = this.requests.map(({ requestId, callId, title, toolKind, options }) => ({
      requestId, callId, title, toolKind, options: options.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
    }));
    this.realtime.approval(this.requests.length > 0);
  }

  // A button of a request pressed. What came of it shows as the request settles; only why it did not is said: lightly
  // where another Surface answered first, as the request has left the transcript already, and otherwise as any choice
  // not taken, the request's buttons taken up again to be pressed once more.
  private async answer(requestId: string, optionId: string): Promise<void> {
    const t = this.host.t;
    const session = this.handle.session();
    if (!session) {
      this.reportChoice(t('failed.permission'), failure(t('app.session_gone'), false));
      return;
    }
    const answer = await session.answerPermission(requestId, optionId);
    if (answer.ok) return;
    if (!answer.unavailable && answer.detail?.kind === 'settled') {
      this.reportChoice(t('failed.permission'), { ok: false, unavailable: true, message: t('conversation.already_answered') });
      return;
    }
    this.drawPermissions();
    this.reportChoice(t('failed.permission'), answer);
  }

  // The usage drawn starts from what the chat's record keeps, so a chat shows it as it opens, and takes what the Host
  // writes there since, as after turns this view did not hear; while a turn runs, what it streams is newer. It is
  // forgotten when the agent goes on in another conversation; a chat resumed on another session stays in its own.
  private takeUsage(session: Session | null): void {
    const before = JSON.stringify(this.usage.usage());
    const kept = this.handle.record === null ? null : keptUsage(this.handle.record);
    const recorded = JSON.stringify(kept);
    if (recorded !== this.recordedUsage) {
      this.recordedUsage = recorded;
      if (!this.usage.known() || (session?.currentTurn() ?? null) === null) {
        this.usage.start(kept);
        this.usageOf = kept?.agentSessionId ?? null;
      }
    }
    const conversation = session?.agentSessionId() ?? null;
    if (session !== null && conversation !== null) {
      if (this.usageOf !== null && this.usageOf !== conversation && this.usageOf !== session.id) this.usage.start(null);
      this.usageOf = conversation;
    }
    if (JSON.stringify(this.usage.usage()) !== before) this.drawUsage();
  }

  private drawUsage(): void {
    this.transcript.apply({ type: 'usage', usage: this.usage.usage(), timestamp: null });
  }

  private async loadHistory(session: Session): Promise<void> {
    const turnRunning = session.currentTurn() !== null;
    const history = await session.transcript.history();
    if (this.disposed || session.id !== this.boundSessionId) return;
    if (history.ok) {
      this.replayUnavailable = false;
      this.replayDoubted = false;
      this.historyProblem = null;
      this.transcript.replay(this.usage.history(history.value.flatMap((event) => withoutSpoken(event) ?? [])));
      this.fed = history.value.length > 0;
      this.drawPending();
    } else if (history.unavailable && (turnRunning || session.currentTurn() !== null || !session.isActive() || !this.replayDoubted || Date.now() - this.lastEventAt < 10_000)) {
      // An agent cannot replay while it runs a turn, and a turn may run that this view has not heard start: what
      // streams in is shown, and history is asked for again when a turn ends or, failing that, in a few seconds.
      this.replayDoubted = true;
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = window.setTimeout(() => {
        const live = this.handle.session();
        if (live && live.isActive() && live.currentTurn() === null) void this.loadHistory(live);
      }, 5000);
    } else if (history.unavailable) {
      this.replayUnavailable = true;
    } else {
      this.historyProblem = history.message;
    }
    this.drawNotices();
    this.drawHeader();
  }

  private scheduleReload(): void {
    window.clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      // Asked again even after an answer of no replay: that answer may have come while a turn ran that this view had not heard start.
      const session = this.handle.session();
      if (session) void this.loadHistory(session);
    }, 400);
  }

  private onEvent(event: TranscriptEvent): void {
    // Events streaming in mean a turn runs, even one this view has not heard start, so no replay now is no proof.
    this.lastEventAt = Date.now();
    const typed = withoutSpoken(event);
    if (typed?.type === 'turn_start' && startsAfresh(typed.userPrompt)) {
      this.usage.start(null);
      this.drawUsage();
    }
    const drawn = typed === null ? null : this.usage.event(typed);
    // The prompt drawn while the chat started is this turn: the agent's own turn_start is not drawn twice.
    if (drawn?.type === 'turn_start' && this.shownPrompt !== null && drawn.userPrompt.trim() === this.shownPrompt.trim()) {
      this.shownPrompt = null;
      this.host.settled(this.handle.key);
    } else if (drawn?.type === 'attachment' && drawn.channel === 'user' && this.filesShown) {
      this.fed = true;
    } else if (drawn !== null) {
      this.filesShown = false;
      this.transcript.apply(drawn);
      this.fed = true;
    }
    this.realtime.agent(event);
    this.empty.hidden = true;
    if (event.type === 'done') this.scheduleReload();
  }

  private onTurn(event: TurnEvent): void {
    if (event.type === 'turn.finished') {
      this.lastFinished = event;
      if (this.queued?.turnId === event.turnId) this.queued = null;
      this.scheduleReload();
    }
    if (event.type === 'turn.started' && this.queued?.turnId === event.turnId) this.queued = null;
    this.drawComposer();
  }

  // A chat's first prompt shows at once, before the agent's transcript holds it; with nothing to show, the empty state.
  private drawPending(): void {
    const starting = this.handle.record?.starting?.prompt ?? null;
    const pending = this.host.pending(this.handle.key) ?? (starting === null ? null : promptText(starting));
    this.shownPrompt = null;
    this.filesShown = false;
    if (pending !== null && this.fed) {
      // The history holds this prompt once the agent took it, and then it is the history's own turn.
      this.host.settled(this.handle.key);
    } else if (pending !== null) {
      this.shownPrompt = pending;
      this.transcript.apply({ type: 'turn_start', userPrompt: pending, turnId: null, timestamp: null });
      const files = this.host.pendingFiles(this.handle.key);
      for (const content of files.map(shownPart)) this.transcript.apply({ type: 'attachment', channel: 'user', content, timestamp: null });
      this.filesShown = files.length > 0;
    }
    this.empty.hidden = this.fed || this.shownPrompt !== null;
  }

  private nearEnd(): boolean {
    return this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80;
  }

  private scrollToEnd(): void {
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.stuck = true;
    this.jump.hidden = true;
  }

  private autosize(): void {
    this.textarea.style.height = 'auto';
    this.textarea.style.height = `${this.textarea.scrollHeight}px`;
  }

  private drawHeader(): void {
    const t = this.host.t;
    const session = this.handle.session();
    this.titleElement.textContent = this.handle.title();
    this.element.setAttribute('aria-label', this.handle.title());
    this.metaElement.textContent = this.handle.meta();
    this.badges.replaceChildren(stateBadge(this.state(session)), this.metaElement);
    const width = this.host.width() === 'fill' ? 'width-column' : 'width-fill';
    const values = [this.handle.rename ? 'rename' : '', session ? 'end' : this.handle.resume ? 'resume' : '', width, this.handle.remove ? 'remove' : ''].filter(Boolean);
    // The menu is drawn again only when its items change, so a redraw never closes it under the person's pointer.
    if (values.join(' ') !== this.menuItems || this.menu === null) {
      this.menuItems = values.join(' ');
      this.menu = this.drawMenu(values);
      this.menuSlot.replaceChildren(...(this.menu ? [this.menu] : []));
    }
    this.drawChoices();
  }

  private drawMenu(values: string[]): HTMLElement | null {
    const t = this.host.t;
    const items: HTMLElement[] = [];
    const item = (value: string, label: string, tone?: string) => h('li', {}, h('button', { type: 'button', 'data-value': value, 'data-tone': tone, ...info(label, t(`info.${value.replace('-', '_')}`)) }, label));
    for (const value of values) {
      if (value === 'remove') items.push(h('li', {}, h('hr')), item('remove', t('conversation.remove'), 'danger'));
      else if (value.startsWith('width-')) items.push(h('li', {}, h('hr')), item(value, t(`conversation.${value.replace('-', '_')}`)));
      else items.push(item(value, t(`conversation.${value}`)));
    }
    if (items[0]?.firstElementChild?.localName === 'hr') items.shift();
    if (items.length > 0) {
      const menu = ds('frontier-menu', {},
        h('button', { type: 'button', 'data-variant': 'ghost', ...info(t('conversation.more'), t('info.more')) }, t('conversation.more'), icon('down')),
        h('menu', {}, ...items),
      );
      menu.addEventListener('frontier-select', (event) => {
        const value = (event as CustomEvent<{ value: string }>).detail?.value;
        if (value === 'rename') void this.rename();
        else if (value === 'end') void this.end();
        else if (value === 'resume') void this.resume();
        else if (value === 'remove') void this.remove();
        else if (value === 'width-fill' || value === 'width-column') this.setWidth(value === 'width-fill' ? 'fill' : 'column');
      });
      return menu;
    }
    return null;
  }

  // The runtime, the model and mode where the agent lets them change, and the commands it offers sit in the composer's bar.
  private drawChoices(): void {
    const t = this.host.t;
    const session = this.handle.session();
    // Drawn again only when what it shows changes, so an open select is never replaced under the person.
    const signature = JSON.stringify([this.host.runtimeTitle(this.handle.runtimeId), session?.id ?? null, session?.model() ?? null, session?.modes() ?? null, session?.commands() ?? [], withoutStars(this.handle.models()), session?.permissionMode() ?? null, this.handle.permissionModes()]);
    if (signature === this.choicesSignature) {
      if (this.modelSelect) showStars(this.modelSelect, this.handle.models());
      return;
    }
    this.modelSelect = null;
    this.choicesSignature = signature;
    // The transcript names a mode by the name the agent gives it; a new list redraws it, so it is set only when it changes.
    const modes = JSON.stringify(session?.modes().available ?? []);
    if (modes !== this.modesSignature) {
      this.modesSignature = modes;
      this.transcript.modes = session?.modes().available ?? [];
    }
    const choices: HTMLElement[] = [ds('frontier-badge', { title: this.handle.meta() }, this.host.runtimeTitle(this.handle.runtimeId))];
    if (session) {
      const groups = this.handle.models();
      if (groups.length > 0) {
        const current = session.model();
        const { select, element } = modelPicker({
          context: this.host.context, runtimeId: this.handle.runtimeId, groups, chosen: current?.modelId ?? '', unchosen: t('conversation.default_model'),
          attributes: { label: t('conversation.model'), placeholder: t('conversation.find_model'), empty: t('conversation.no_model'), 'star-hint': t('model.star_hint'), 'data-size': 'small', 'data-variant': 'ghost', ...info(t('conversation.model'), t('info.chat_model')) },
          notStarred: (answer) => this.host.toast(failedToast(t, t('failed.star'), answer)),
        });
        this.modelSelect = select;
        select.addEventListener('change', async () => {
          if (select.value === '') return;
          this.reportChoice(t('failed.model'), await session.setModel({ modelId: select.value }), t('conversation.model_unavailable'));
        });
        choices.push(element);
        const version = groups.flatMap((group) => group.versions).find((entry) => entry.id === current?.modelId);
        for (const setting of version?.settings ?? []) choices.push(this.settingControl(session, setting, current?.settings ?? {}));
      } else {
        const model = session.model();
        if (model) choices.push(ds('frontier-badge', {}, model.modelId));
      }
      const permissions = this.permissionControl(session);
      if (permissions) choices.push(permissions);
      const modes = session.modes();
      if (modes.available.length > 0) {
        const select = h('select', { 'aria-label': t('conversation.mode'), 'data-size': 'small', 'data-variant': 'ghost', ...info(t('conversation.mode'), t('info.mode')) },
          ...modes.available.map((mode) => h('option', { value: mode.id, selected: mode.id === modes.current, title: mode.description ?? undefined }, mode.name)));
        select.addEventListener('change', async () => {
          this.reportChoice(t('failed.mode'), await session.setMode(select.value));
        });
        choices.push(select);
      }
      const commands = session.commands();
      if (commands.length > 0) {
        const select = h('select', { 'aria-label': t('conversation.commands'), 'data-size': 'small', 'data-variant': 'ghost', ...info(t('conversation.commands'), t('info.commands')) },
          h('option', { value: '', selected: true }, t('conversation.commands')),
          ...commands.map((command) => h('option', { value: command.name, title: command.description || undefined }, `/${command.name}`)));
        select.addEventListener('change', () => {
          if (select.value === '') return;
          this.startWith(select.value);
          select.value = '';
        });
        choices.push(select);
      }
    }
    this.choices.replaceChildren(...choices);
  }

  // A command chosen takes the place of any the prompt starts with.
  private startWith(command: string): void {
    this.textarea.value = `/${command} ${this.textarea.value.replace(/^\/\S*\s*/, '')}`;
    this.autosize();
    this.textarea.focus();
  }

  // How far the agent acts without asking, of the modes its runtime offers, and the one it is in though the runtime no
  // longer offers it; a change applies at once, and is kept for a session the chat resumes on.
  private permissionControl(session: Session): HTMLElement | null {
    const t = this.host.t;
    const current = session.permissionMode();
    const offered = offeredModes(this.handle.permissionModes());
    if (offered.length === 0) return null;
    const shown = offeredModes([...offered, current]);
    const select = h('select', { 'aria-label': t('conversation.permissions'), 'data-size': 'small', 'data-variant': 'ghost', ...info(t('conversation.permissions'), t('info.chat_permission_mode')) },
      ...shown.map((mode) => h('option', { value: mode, selected: mode === current, title: t(`permission.${mode}_description`) }, t(`permission.${mode}`))));
    select.addEventListener('change', async () => {
      const mode = select.value;
      if (!isPermissionMode(mode)) return;
      const answer = await session.setPermissionMode(mode);
      this.reportChoice(t('failed.permission_mode'), answer);
      if (answer.ok) void this.handle.keepPermissionMode?.(mode);
    });
    return select;
  }

  private settingControl(session: Session, field: Field, values: Record<string, string | number | boolean>): HTMLElement {
    const label = field.label;
    if (field.type !== 'select' || !Array.isArray(field.choices)) return h('span', {});
    const current = values[field.key] ?? field.default ?? '';
    const select = h('select', { 'aria-label': label, 'data-size': 'small', 'data-variant': 'ghost', ...info(label, field.description || this.host.t('info.setting')) },
      ...(field.choices as readonly { value: string; label?: string }[]).map((choice) => h('option', { value: choice.value, selected: choice.value === current }, choice.label ?? choice.value)));
    select.addEventListener('change', async () => {
      const model = session.model();
      if (!model) return;
      const answer = await session.setModel({ modelId: model.modelId, settings: { ...model.settings, [field.key]: select.value } });
      this.reportChoice(this.host.t('failed.setting', { setting: label }), answer, this.host.t('conversation.model_unavailable'));
    });
    return select;
  }

  private setWidth(width: Width): void {
    this.host.setWidth(width);
    this.element.dataset.width = width;
    this.drawHeader();
  }

  // What an act did shows in the chat itself, so only why it did not is said.
  private reportAction(undone: string, answer: Result<unknown>): void {
    if (answer.ok) this.drawHeader();
    else this.host.toast(failedToast(this.host.t, undone, answer));
  }

  // A choice the agent did not take gives way to the one it still runs on.
  private reportChoice(undone: string, answer: Result<unknown>, unavailableText?: string): void {
    if (!answer.ok) {
      this.choicesSignature = '';
      this.drawChoices();
    }
    this.reportAction(undone, !answer.ok && answer.unavailable && unavailableText ? { ...answer, message: unavailableText } : answer);
  }

  private drawNotices(): void {
    const t = this.host.t;
    const session = this.handle.session();
    const notices: Notice[] = [];
    const starting = this.handle.record?.starting ?? null;
    if (starting?.late) {
      // Frontier's words for a step name the worker by its id, which a person knows by its name.
      const step = (starting.step ?? '').replaceAll(this.handle.workerId, this.host.workerTitle(this.handle.workerId)).replace(/[.…\s]+$/, '');
      notices.push({ tone: 'warning', title: t('notice.late_title'), text: step === '' ? t('notice.late') : t('notice.late_step', { step }) });
    } else if (!starting && this.handle.record?.startFailure && (!session || session.isActive())) {
      notices.push({ tone: 'danger', title: t('notice.start_failed_title'), text: this.handle.record.startFailure, ...(this.handle.resume && !session ? { action: { label: t('notice.try_again'), said: t('info.try_again_start'), run: () => void this.resume() } } : {}) });
    } else if (!starting && !session && this.handle.record?.releasedAt) {
      notices.push({ tone: 'info', title: t('notice.ended_title'), text: t('notice.ended'), ...(this.handle.resume ? { action: { label: t('conversation.resume'), said: t('info.resume'), run: () => void this.resume() } } : {}) });
    }
    if (!starting && session && !session.isActive()) notices.push({ tone: 'warning', title: t('notice.inactive_title'), text: session.inactiveReason() ?? t('notice.inactive') });
    if (this.replayUnavailable) notices.push({ tone: 'info', title: t('notice.no_replay_title'), text: t('notice.no_replay') });
    if (this.historyProblem) {
      notices.push({ tone: 'warning', title: t('notice.history_title'), text: this.historyProblem, action: { label: t('notice.try_again'), said: t('info.try_again_history'), run: () => { const live = this.handle.session(); if (live) void this.loadHistory(live); } } });
    }
    this.notices.replaceChildren(...notices.filter((notice): notice is NonNullable<Notice> => notice !== null).map((notice) => h('div', { role: notice.tone === 'danger' ? 'alert' : 'status', 'data-tone': notice.tone },
      h('p', {}, h('strong', {}, notice.title), notice.text),
      notice.action ? h('button', { type: 'button', 'data-size': 'small', ...info(notice.action.label, notice.action.said), onclick: notice.action.run }, notice.action.label) : null,
    )));
  }

  private drawComposer(): void {
    const t = this.host.t;
    const session = this.handle.session();
    this.badges.replaceChildren(stateBadge(this.state(session)), this.metaElement);
    const turn = session?.currentTurn() ?? null;
    const inactive = session !== null && !session.isActive();
    const starting = Boolean(this.handle.record?.starting);
    this.element.toggleAttribute('data-starting', starting);
    window.clearInterval(this.ticker);
    // What the composer says sits in its own bar, so the composer never moves as a turn starts and ends.
    const statusParts: (HTMLElement | string)[] = [];
    if (starting) {
      statusParts.push(this.startingStatus);
    } else if (inactive) {
      statusParts.push(t('composer.inactive_hint'));
    } else if (turn && turn.startedAt !== null) {
      const startedAt = turn.startedAt;
      const label = ds('frontier-badge', { 'data-tone': 'success', 'data-state': 'running' }, t('turn.running', { time: clock(Date.now() - startedAt) }));
      this.ticker = window.setInterval(() => (label.textContent = t('turn.running', { time: clock(Date.now() - startedAt) })), 1000);
      statusParts.push(label);
    } else if (turn) {
      statusParts.push(ds('frontier-badge', { 'data-tone': 'warning' }, t('turn.waiting')));
    } else if (this.lastFinished?.error) {
      statusParts.push(t('turn.failed_because', { error: this.lastFinished.error }));
    }
    if (session && !session.promptCapabilities().image && this.attachments.some((file) => file.type.startsWith('image/'))) statusParts.push(t('composer.no_images_hint'));
    if (this.queued) {
      const queued = this.queued;
      statusParts.push(ds('frontier-badge', { 'data-tone': 'warning', title: queued.text }, t('turn.queued')));
      statusParts.push(h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small', ...info(t('turn.cancel_queued'), t('info.cancel_queued')), onclick: async () => {
        const live = this.handle.session();
        if (!live) return;
        const answer = await live.cancel(queued.turnId);
        if (answer.ok) {
          this.queued = null;
          if (this.textarea.value === '') this.textarea.value = queued.text;
        }
        this.reportAction(t('failed.queued'), answer);
        this.drawComposer();
      } }, t('turn.cancel_queued')));
    }
    if (statusParts.length !== 1 || this.status.childNodes.length !== 1 || statusParts[0] !== this.status.firstChild) this.status.replaceChildren(...statusParts);
    this.stopButton.hidden = !turn;
    this.sendButton.disabled = this.sending || inactive || starting;
    this.sendButton.setAttribute('aria-busy', String(this.sending));
    this.sendButton.setAttribute('aria-label', turn ? t('composer.queue') : t('composer.send'));
    this.sendButton.title = turn ? t('composer.queue') : t('composer.send');
    say(this.sendButton, turn ? t('composer.queue') : t('composer.send'), turn ? t('info.queue') : t('info.send'));
    this.drawChips();
  }

  // Drawn again only when the files change, so a redraw for a turn never takes the keyboard off a chip.
  private drawChips(): void {
    const drawn = this.attachments.map((file) => `${file.name} ${file.data.length}`).join('\n');
    if (drawn === this.chipsDrawn) return;
    this.chipsDrawn = drawn;
    drawChips(this.chips, this.attachments, this.host.language, this.host.t, () => this.drawComposer(), this.attachButton);
  }

  private async addFiles(files: File[]): Promise<void> {
    this.attachments.push(...await attachmentsOf(files));
    this.problem.textContent = '';
    this.drawComposer();
  }

  private async send(): Promise<void> {
    const t = this.host.t;
    const text = this.textarea.value.trim();
    if (this.sending || (text === '' && this.attachments.length === 0)) return;
    const capabilities = this.handle.session()?.promptCapabilities() ?? { image: true, audio: true, embeddedContext: true };
    const built = buildPrompt(text, this.attachments, capabilities);
    if (!built.ok) {
      this.problem.textContent = t('composer.refused', { kinds: built.kinds.map((kind) => t(`composer.kind_${kind}`)).join(', '), names: built.refused.join(', ') });
      return;
    }
    this.sending = true;
    this.problem.textContent = '';
    this.drawComposer();
    const answer = await this.handle.prompt(built.prompt, false);
    this.sending = false;
    if (answer.ok) {
      if (answer.value.queued && answer.value.turnId !== null) this.queued = { turnId: answer.value.turnId, text };
      this.textarea.value = '';
      this.attachments = [];
      this.host.saveDraft(this.handle.key, '');
      this.autosize();
      this.scrollToEnd();
    } else {
      this.problem.textContent = answer.message;
    }
    this.drawComposer();
  }

  // What the person said in real time goes as the next prompt: a turn running or waiting is cancelled first, so
  // speaking over the agent replaces what it was doing.
  private async sendSpoken(text: string): Promise<Result<unknown>> {
    const session = this.handle.session();
    if (session !== null) {
      const waiting = this.queued;
      if (waiting !== null) {
        const cancelled = await session.cancel(waiting.turnId);
        if (cancelled.ok) this.queued = null;
      }
      const turn = session.currentTurn();
      if (turn !== null) await session.cancel(turn.turnId);
    }
    const answer = await this.handle.prompt(text, true);
    if (answer.ok && answer.value.queued && answer.value.turnId !== null) this.queued = { turnId: answer.value.turnId, text };
    if (answer.ok) this.scrollToEnd();
    this.drawComposer();
    return answer;
  }

  private drawRealtime(state: RealtimeState): void {
    const t = this.host.t;
    const on = state.phase !== 'off' && state.phase !== 'failed';
    this.realtimeButton.setAttribute('aria-pressed', String(on));
    this.realtimeButton.dataset.variant = on ? 'primary' : 'ghost';
    this.realtimeButton.dataset.phase = state.phase;
    const label = on ? t('realtime.stop') : t('realtime.label');
    this.realtimeButton.setAttribute('aria-label', label);
    this.realtimeButton.title = label;
    say(this.realtimeButton, label, on ? t('info.realtime_stop') : t('info.realtime'));
    const parts: (HTMLElement | string)[] = [];
    if (state.phase !== 'off' && state.phase !== 'failed') {
      parts.push(ds('frontier-badge', { 'data-tone': state.phase === 'hearing' ? 'success' : state.phase === 'speaking' ? 'info' : state.phase === 'approval' ? 'warning' : 'muted', 'data-state': state.phase }, t(`realtime.${state.phase}`)));
    }
    if (state.heard !== '') parts.push(h('q', { class: 'heard' }, state.heard));
    if (state.problem !== null) parts.push(h('span', { class: 'realtime-problem', 'data-tone': 'danger', role: 'alert' }, state.problem));
    this.realtimeStatus.replaceChildren(...parts);
    this.realtimeStatus.hidden = parts.length === 0;
  }

  private async stop(): Promise<void> {
    const session = this.handle.session();
    const turn = session?.currentTurn();
    if (!session || !turn) return;
    this.stopButton.disabled = true;
    const answer = await session.cancel(turn.turnId);
    this.stopButton.disabled = false;
    this.reportAction(this.host.t('failed.stop'), answer);
  }

  // An ended chat's files are read through the session it last ran on, which keeps them; only a chat this view has
  // seen no session of has none to read through.
  private async openFile(path: string, line: number | null): Promise<void> {
    const session = this.handle.session() ?? this.lastSession;
    const file = placeOf(session?.directory() ?? '', path, line);
    const opened = session === null ? failure(this.host.t('failed.file_ended'), false) : await this.host.openFile(session, file);
    if (!opened.ok) this.reportAction(this.host.t('failed.file', { name: file.path.split(/[\\/]/).at(-1) || file.path }), opened);
  }

  private async end(): Promise<void> {
    this.reportAction(this.titled('failed.end'), await this.handle.end());
  }

  private async resume(): Promise<void> {
    if (this.handle.resume) this.reportAction(this.titled('failed.resume'), await this.handle.resume());
  }

  private async rename(): Promise<void> {
    if (!this.handle.rename) return;
    const title = await this.host.promptName(this.host.t(this.handle.record === null ? 'conversation.rename_session_title' : 'conversation.rename_title'), this.handle.title());
    if (title === null || title.trim() === '') return;
    this.reportAction(this.titled('failed.rename'), await this.handle.rename(title.trim()));
  }

  private async remove(): Promise<void> {
    if (!this.handle.remove) return;
    const confirmed = await this.host.confirm(this.host.t('conversation.remove_title'), this.host.t('conversation.remove_message', { title: this.handle.title() }), this.host.t('conversation.remove_confirm'));
    if (confirmed) this.reportAction(this.titled('failed.remove'), await this.handle.remove());
  }

  // By the chat's name, as a toast may be read once another chat shows.
  private titled(token: string): string {
    return this.host.t(token, { title: this.handle.title() });
  }
}

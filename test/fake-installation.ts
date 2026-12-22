import type {
  AvailableModel,
  Failure,
  Field,
  HostRegistration,
  PermissionEvent,
  PermissionMode,
  PermissionOption,
  PermissionRequest,
  PromptCapabilities,
  Result,
  RuntimeOnWorker,
  SessionCreateOptions,
  SessionCommand,
  SessionMode,
  SessionModel,
  SessionPromptOptions,
  Subscription,
  TranscriptEvent,
  TurnEvent,
} from '../../application';

type Handler<T> = (value: T) => void;

function listeners<T>() {
  const set = new Set<Handler<T>>();
  const told = new Map<Handler<T>, (failure: Failure) => void>();
  return {
    add(handler: Handler<T>): Subscription {
      set.add(handler);
      return { unsubscribe: () => { set.delete(handler); told.delete(handler); }, onLost: (lost) => { told.set(handler, lost); } };
    },
    // The connection drops. As the Application context does, a subscriber that asked to be told is told and hears
    // no more, and one that did not is followed for again and keeps hearing.
    lose(failure: Failure) {
      for (const [handler, lost] of [...told]) {
        set.delete(handler);
        told.delete(handler);
        lost(failure);
      }
    },
    emit(value: T) {
      for (const handler of [...set]) handler(value);
    },
    get size() {
      return set.size;
    },
  };
}

const notFound = (message: string): Failure => ({ ok: false, message, retriable: false });

// A file on a worker, by its absolute path: its text, or null where it is not text, and its whole size where only its
// first part is read.
export type FakeFile = string | { text: string | null; sizeBytes: number };
const READ_LIMIT = 1024 * 1024;

// A session's files as its worker reads them: by a path relative to the directory the session works in, or an
// absolute one inside it, every other path refused; what is answered names the file by its path relative to that
// directory.
function fakeFiles(installation: FakeInstallation, sessionId: string, directory: () => string) {
  const ok = <T>(value: T): Result<T> => ({ ok: true, value });
  const scoped = (path: string): string | null => {
    const root = directory();
    if (path.startsWith('/') && path !== root && !path.startsWith(`${root}/`)) return null;
    const relative = path.startsWith('/') ? path.slice(root.length) : path;
    const segments: string[] = [];
    for (const segment of relative.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment !== '..') segments.push(segment);
      else if (segments.pop() === undefined) return null;
    }
    return segments.join('/');
  };
  const outside = (path: string): Failure => notFound(`the path ${path} is outside the session's directory`);
  const unreachable = (): Failure | null => (installation.filesUnreachable === null ? null : notFound(installation.filesUnreachable));
  // The files under the session's directory, by their paths relative to it.
  const held = (): Record<string, FakeFile> => {
    const root = `${directory()}/`;
    return Object.fromEntries(Object.entries(installation.files).filter(([path]) => path.startsWith(root)).map(([path, file]) => [path.slice(root.length), file]));
  };
  return {
    async list(input: { path: string }) {
      const refused = unreachable();
      if (refused !== null) return refused;
      const at = scoped(input.path);
      if (at === null) return outside(input.path);
      const under = Object.keys(held()).filter((file) => at === '' || file.startsWith(`${at}/`)).map((file) => (at === '' ? file : file.slice(at.length + 1)));
      if (at !== '' && under.length === 0) return notFound(`nothing is at ${at}`);
      const names = [...new Set(under.map((file) => file.split('/')[0]!))].sort();
      return ok({ path: at, entries: names.map((name) => ({ name, kind: under.includes(name) ? 'file' : 'directory', sizeBytes: null, modifiedAt: 0, symlinkTarget: null })), truncated: false, totalEntries: names.length });
    },
    async read(input: { path: string }) {
      installation.reads.push(input.path);
      const refused = unreachable();
      if (refused !== null) return refused;
      const path = scoped(input.path);
      if (path === null) return outside(input.path);
      const file = held()[path];
      if (file === undefined) return notFound(`nothing is at ${path}`);
      const text = typeof file === 'string' ? file : file.text;
      const sizeBytes = typeof file === 'string' ? new TextEncoder().encode(file).length : file.sizeBytes;
      return ok({ path, data: new TextEncoder().encode(text ?? ''), text, sizeBytes, lines: text === null ? null : text.split('\n').length, modifiedAt: 0, truncatedAt: sizeBytes > READ_LIMIT ? READ_LIMIT : null });
    },
  };
}

export class FakeStore {
  private readonly entries = new Map<string, { value: unknown; revision: string }>();
  private counter = 0;
  private readonly watchers = listeners<{ key: string; kind: 'written' | 'deleted' }>();
  // Every value written at each key, oldest first.
  private readonly written = new Map<string, unknown[]>();

  private write(key: string, value: unknown): string {
    this.counter += 1;
    const revision = `r${this.counter}`;
    this.entries.set(key, { value: structuredClone(value), revision });
    this.written.set(key, [...(this.written.get(key) ?? []), structuredClone(value)]);
    queueMicrotask(() => this.watchers.emit({ key, kind: 'written' }));
    return revision;
  }

  writes(key: string): unknown[] {
    return [...(this.written.get(key) ?? [])];
  }

  async getJson<T>(key: string): Promise<Result<T | null>> {
    const entry = this.entries.get(key);
    return { ok: true, value: entry ? (structuredClone(entry.value) as T) : null };
  }
  async getString(key: string): Promise<Result<string | null>> {
    const entry = this.entries.get(key);
    return { ok: true, value: entry ? String(entry.value) : null };
  }
  async getJsonEntry<T>(key: string): Promise<Result<{ value: T; revision: string } | null>> {
    const entry = this.entries.get(key);
    return { ok: true, value: entry ? { value: structuredClone(entry.value) as T, revision: entry.revision } : null };
  }
  async putJson(options: { key: string; value: unknown }): Promise<Result> {
    this.write(options.key, options.value);
    return { ok: true, value: undefined };
  }
  async putJsonEntry(options: { key: string; value: unknown; revision: string | null }): Promise<Result<{ revision: string }>> {
    const current = this.entries.get(options.key)?.revision ?? null;
    if (current !== options.revision) return { ok: false, message: 'The key changed.', retriable: true, detail: { revision: current } };
    return { ok: true, value: { revision: this.write(options.key, options.value) } };
  }
  async delete(key: string): Promise<Result> {
    if (this.entries.delete(key)) queueMicrotask(() => this.watchers.emit({ key, kind: 'deleted' }));
    return { ok: true, value: undefined };
  }
  async list(prefix: string): Promise<Result<string[]>> {
    return { ok: true, value: [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort() };
  }
  watch(prefix: string, handler: Handler<{ key: string; kind: 'written' | 'deleted' }>): Subscription {
    return this.watchers.add((change) => {
      if (change.key.startsWith(prefix)) handler(change);
    });
  }
  // The connection drops: every watch that asked to be told is told so, and hears no more.
  lose(failure: Failure): void {
    this.watchers.lose(failure);
  }

  peek(key: string): unknown {
    return this.entries.get(key)?.value;
  }
  seed(key: string, value: unknown): void {
    this.write(key, value);
  }
}

export type Agent = (session: FakeSession, turnId: string, prompt: SessionPromptOptions['prompt']) => Promise<void> | void;

export class FakeSession {
  readonly id: string;
  readonly runtimeId: string;
  readonly workerId: string;
  readonly visibility = 'public' as const;
  readonly createdAt: number;
  // Where it works: a workspace of a project, or a folder of its own.
  readonly place: FakePlace;
  readonly files: ReturnType<typeof fakeFiles>;
  readonly options: SessionCreateOptions;
  agentId: string | null;
  // What it is called: the name given as it started, else its work name, its branch or its runtime's title.
  named: string;
  nameFailure: Failure | null = null;
  active = true;
  reason: string | null = null;
  // Empty until the agent reports its modes, which it does once it opens, after the session is created.
  modeState: { current: string | null; available: SessionMode[] } = { current: null, available: [] };
  modelState: SessionModel | null = null;
  commandState: SessionCommand[] = [];
  capabilities: PromptCapabilities = { image: true, audio: false, embeddedContext: true };
  history: TranscriptEvent[] = [];
  replay = true;
  // How many times a view was given the history.
  replays = 0;
  turn: { turnId: string; startedAt: number | null } | null = null;
  queued: { turnId: string; prompt: SessionPromptOptions['prompt'] } | null = null;
  prompts: SessionPromptOptions['prompt'][] = [];
  canceled: string[] = [];
  // How far its agent acts without asking, each mode a caller set, and what setting one next answers instead.
  permissionModeState: PermissionMode;
  readonly permissionModeCalls: PermissionMode[] = [];
  permissionModeFailure: Failure | { ok: false; unavailable: true; message: string } | null = null;
  // The agent's requests that wait on a person, oldest first, each answer a caller gave, and what answering next
  // answers instead.
  held: PermissionRequest[] = [];
  // How many the Host's record counts, as the worker last reported them, a few seconds behind; null keeps it on the
  // requests held.
  reported: number | null = null;
  readonly answers: { requestId: string; optionId: string }[] = [];
  answerFailure: Failure | { ok: false; unavailable: true; message: string } | null = null;
  private turns = 0;
  readonly followers = listeners<TranscriptEvent>();
  readonly turnWatchers = listeners<TurnEvent>();
  readonly permissionWatchers = listeners<PermissionEvent>();
  private readonly installation: FakeInstallation;

  constructor(installation: FakeInstallation, id: string, options: SessionCreateOptions, place: FakePlace) {
    this.installation = installation;
    this.id = id;
    this.options = options;
    this.runtimeId = options.runtimeId;
    this.workerId = options.workerId;
    this.createdAt = installation.now();
    this.place = place;
    this.files = fakeFiles(installation, id, () => this.place.directory);
    this.agentId = options.agentSessionId ?? `agent-${id}`;
    this.permissionModeState = options.permissionMode ?? 'allow';
    this.named = options.name ?? options.workName ?? place.branch ?? installation.runtimes.find((runtime) => runtime.id === options.runtimeId)?.title ?? options.runtimeId;
  }

  name(): string { return this.named; }
  async rename(name: string): Promise<Result> {
    if (this.nameFailure) return this.nameFailure;
    this.named = name;
    this.installation.changed('session', this.id);
    return { ok: true, value: undefined };
  }

  projectId(): string | null { return this.place.projectId; }
  workspaceId(): string | null { return this.place.workspaceId; }
  directory(): string { return this.place.directory; }
  branch(): string | null { return this.place.branch; }
  model(): SessionModel | null { return this.modelState; }
  agentSessionId(): string | null { return this.agentId; }
  promptedAt: number | null = null;
  lastPromptAt(): number | null { return this.promptedAt; }
  currentTurn() { return this.turn ?? (this.queued ? { turnId: this.queued.turnId, startedAt: null } : null); }
  isActive(): boolean { return this.active; }
  inactiveReason(): string | null { return this.active ? null : this.reason; }
  modes() { return this.modeState; }
  commands(): SessionCommand[] { return [...this.commandState]; }
  promptCapabilities(): PromptCapabilities { return this.capabilities; }
  permissionMode(): PermissionMode { return this.permissionModeState; }
  pendingPermissions(): number { return this.reported ?? this.held.length; }

  // The worker's report reaching the Host's record, told through sessions.onChanged.
  reportPending(count: number | null): void {
    this.reported = count;
    this.installation.changed('session', this.id);
  }

  // The agent reporting itself as it opens, told through sessions.onChanged as the Application context tells it.
  report(available: SessionMode[], current: string | null): void {
    this.modeState = { current, available };
    this.installation.changed('session', this.id);
  }

  // The agent listing the commands it offers, told through sessions.onChanged as the Application context tells it.
  listCommands(commands: SessionCommand[]): void {
    this.commandState = commands;
    this.installation.changed('session', this.id);
  }

  // The agent changing its own mode, as when it leaves plan mode.
  switchMode(modeId: string): void {
    this.modeState = { ...this.modeState, current: modeId };
    this.emit({ type: 'mode', modeId, timestamp: this.installation.now() });
    this.installation.changed('session', this.id);
  }

  emit(event: TranscriptEvent, replayed: readonly TranscriptEvent[] = [event]): void {
    this.history.push(...replayed);
    this.followers.emit(event);
  }

  async prompt(options: SessionPromptOptions): Promise<Result<{ turnId: string; queued: boolean }>> {
    if (!this.active) return { ok: false, message: this.reason ?? 'The session is inactive.', retriable: true };
    this.turns += 1;
    const turnId = `${this.id}-turn-${this.turns}`;
    this.prompts.push(options.prompt);
    if (this.turn) {
      if (this.queued) this.canceled.push(this.queued.turnId);
      this.queued = { turnId, prompt: options.prompt };
      this.turnWatchers.emit({ type: 'turn.queued', sessionId: this.id, turnId, timestamp: this.installation.now() });
      this.installation.changed('session', this.id);
      return { ok: true, value: { turnId, queued: true } };
    }
    void this.run(turnId, options.prompt);
    return { ok: true, value: { turnId, queued: false } };
  }

  private async run(turnId: string, prompt: SessionPromptOptions['prompt']): Promise<void> {
    this.turn = { turnId, startedAt: this.installation.now() };
    this.turnWatchers.emit({ type: 'turn.started', sessionId: this.id, turnId, timestamp: this.installation.now() });
    this.installation.changed('session', this.id);
    // A turn starts live with its prompt's texts joined by a line break; replayed, an agent gives each text by itself.
    const texts = typeof prompt === 'string' ? [prompt] : prompt.flatMap((part) => (part.type === 'text' ? [part.text] : []));
    const start = (userPrompt: string, id: string | null): TranscriptEvent => ({ type: 'turn_start', userPrompt, turnId: id, timestamp: this.installation.now() });
    this.emit(start(texts.join('\n'), turnId), texts.map((text) => start(text, null)));
    if (typeof prompt !== 'string') {
      for (const part of prompt) if (part.type !== 'text') this.emit({ type: 'attachment', channel: 'user', content: part, timestamp: null });
    }
    await this.installation.agent(this, turnId, prompt);
  }

  // Ends the turn with the context it used, or null for an agent that reports nothing of it.
  // The agent failed, so the turn is over with no reason to stop.
  fail(turnId: string, error: string): void {
    if (this.turn?.turnId !== turnId) return;
    this.turn = null;
    this.turnWatchers.emit({ type: 'turn.finished', sessionId: this.id, turnId, timestamp: this.installation.now(), stopReason: null, error, usage: null, tokens: null });
    this.installation.changed('session', this.id);
  }

  finish(turnId: string, stopReason: 'end_turn' | 'cancelled' = 'end_turn', contextUsed: number | null = 1200 * this.turns): void {
    if (this.turn?.turnId !== turnId) return;
    const usage = contextUsed === null ? null : { contextUsed, contextWindow: 200000, costAmount: 0.01 * this.turns, costCurrency: 'USD' };
    // No agent replays what a turn used, nor its end.
    if (usage !== null) this.emit({ type: 'usage', usage, timestamp: this.installation.now() }, []);
    this.emit({ type: 'done', stopReason, usage: usage ?? { contextUsed: 0, contextWindow: 0, costAmount: null, costCurrency: null }, timestamp: this.installation.now() }, []);
    // A request its turn held is answered cancelled as the turn ends.
    for (const request of [...this.held]) this.settle(request.requestId, 'canceled');
    this.turn = null;
    this.turnWatchers.emit({ type: 'turn.finished', sessionId: this.id, turnId, timestamp: this.installation.now(), stopReason, error: null, usage, tokens: null });
    this.installation.changed('session', this.id);
    const next = this.queued;
    this.queued = null;
    if (next) void this.run(next.turnId, next.prompt);
  }

  async cancel(turnId: string): Promise<Result> {
    this.canceled.push(turnId);
    if (this.queued?.turnId === turnId) {
      this.queued = null;
      this.installation.changed('session', this.id);
      return { ok: true, value: undefined };
    }
    if (this.turn?.turnId === turnId) {
      this.finish(turnId, 'cancelled');
      return { ok: true, value: undefined };
    }
    return notFound('There is no such turn.');
  }

  async setMode(modeId: string): Promise<Result> {
    this.modeState = { ...this.modeState, current: modeId };
    this.emit({ type: 'mode', modeId, timestamp: this.installation.now() });
    this.installation.changed('session', this.id);
    return { ok: true, value: undefined };
  }

  async setModel(model: { modelId: string; settings?: Record<string, string | number | boolean> }): Promise<Result> {
    if (this.runtimeId === 'runtime-fixed') return { ok: false, unavailable: true, message: 'No model changes.' };
    this.modelState = { modelId: model.modelId, settings: model.settings ?? {} };
    this.installation.changed('session', this.id);
    return { ok: true, value: undefined };
  }

  watchTurns(handler: Handler<TurnEvent>): Subscription {
    return this.turnWatchers.add(handler);
  }

  async setPermissionMode(mode: PermissionMode): Promise<Result> {
    this.permissionModeCalls.push(mode);
    if (this.permissionModeFailure) return this.permissionModeFailure;
    const runtime = this.installation.runtimes.find((entry) => entry.id === this.runtimeId);
    if (!permissionModesOf(runtime).includes(mode)) return { ok: false, retriable: false, field: 'mode', message: `${runtime?.title ?? 'The runtime'} does not offer ${mode}.` };
    this.permissionModeState = mode;
    // Allowing everything answers every request that waits.
    if (mode === 'allow') for (const request of [...this.held]) this.settle(request.requestId, 'allowed');
    this.installation.changed('session', this.id);
    return { ok: true, value: undefined };
  }

  // As the platform hands them over: every request waiting now first, as asked, then each as it comes.
  watchPermissions(handler: Handler<PermissionEvent>): Subscription {
    const waiting = [...this.held];
    queueMicrotask(() => { for (const request of waiting) handler({ type: 'permission.asked', sessionId: this.id, request, timestamp: request.askedAt }); });
    return this.permissionWatchers.add(handler);
  }

  async answerPermission(requestId: string, optionId: string): Promise<Result> {
    this.answers.push({ requestId, optionId });
    if (this.answerFailure) return this.answerFailure;
    const request = this.held.find((entry) => entry.requestId === requestId);
    if (!request) return { ok: false, retriable: false, message: 'No such request waits: it was answered elsewhere, or settled.', detail: { kind: 'settled' } };
    if (!request.options.some((option) => option.optionId === optionId)) return { ok: false, retriable: false, field: 'optionId', message: `The request offers no option ${optionId}.` };
    this.settle(requestId, 'answered', optionId);
    return { ok: true, value: undefined };
  }

  // The agent asking a person, about a tool call of its turn, with an allow and a reject unless it offers others.
  ask(request: Partial<PermissionRequest> & { requestId: string; callId: string; title: string }): PermissionRequest {
    const options: PermissionOption[] = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }];
    const asked: PermissionRequest = { turnId: this.turn?.turnId ?? null, toolKind: 'execute', input: {}, content: [], locations: [], options, askedAt: Date.now(), ...request };
    this.held.push(asked);
    this.permissionWatchers.emit({ type: 'permission.asked', sessionId: this.id, request: asked, timestamp: asked.askedAt });
    this.installation.changed('session', this.id);
    return asked;
  }

  settle(requestId: string, how: 'answered' | 'allowed' | 'canceled' | 'gone', optionId: string | null = null): void {
    if (!this.held.some((entry) => entry.requestId === requestId)) return;
    this.held = this.held.filter((entry) => entry.requestId !== requestId);
    this.permissionWatchers.emit({ type: 'permission.settled', sessionId: this.id, requestId, how, optionId, timestamp: Date.now() });
    this.installation.changed('session', this.id);
  }

  get transcript() {
    return {
      // As a Worker answers: an agent cannot replay while it runs a turn.
      history: async (): Promise<Result<TranscriptEvent[]>> => {
        if (!this.replay) return { ok: false, unavailable: true, message: 'This runtime cannot replay.' };
        if (this.turn !== null) return { ok: false, unavailable: true, message: 'The agent is running a turn.' };
        if (!this.active) return { ok: false, unavailable: true, message: 'The agent is not open on its worker.' };
        this.replays += 1;
        return { ok: true, value: [...this.history] };
      },
      follow: (handler: Handler<TranscriptEvent>) => this.followers.add(handler),
    };
  }
}

export interface FakePlace { projectId: string | null; workspaceId: string | null; directory: string; branch: string | null }

export interface FakeWorkspace { id: string; kind: 'worktree' | 'checkout'; directory: string; branch: string | null; sessionIds: string[]; state: 'making' | 'ready' | 'removing'; problem: string | null }
export interface FakeProject { id: string; name: string; workerId: string; directory: string; problem?: string | null; setupCommands?: string[]; branches?: string[]; workspaces: FakeWorkspace[] }

// A project whose own checkout is its directory, with the worktrees given, each named by its branch.
export function fakeProject(id: string, workerId: string, directory: string, branches: string[] = []): FakeProject {
  return {
    id,
    name: id,
    workerId,
    directory,
    workspaces: [
      { id: `${id}:checkout`, kind: 'checkout', directory, branch: null, sessionIds: [], state: 'ready', problem: null },
      ...branches.map((branch): FakeWorkspace => ({ id: `${id}:${branch}`, kind: 'worktree', directory: `/worktrees/${id}/${branch}`, branch, sessionIds: [], state: 'ready', problem: null })),
    ],
  };
}

// A work name made fit for a branch, as Frontier makes it: at most 30 characters, -2 and on where taken.
function branchOf(project: FakeProject, workName: string | undefined): string {
  const fit = (workName ?? 'carve-lantern').toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'carve-lantern';
  const taken = new Set(project.workspaces.map((workspace) => workspace.branch));
  let branch = fit;
  for (let next = 2; taken.has(branch); next += 1) branch = `${fit.slice(0, 30 - `-${next}`.length)}-${next}`;
  return branch;
}

export interface FakeRuntime {
  id: string;
  title: string;
  reports: Record<string, Omit<RuntimeOnWorker, 'workerId'>>;
  // 'ask' and 'allow' where absent, as a runtime that ties no mode of its agent to 'auto' offers.
  permissionModes?: PermissionMode[];
  // The runtime's own options; none where absent.
  options?: Field[];
}

function permissionModesOf(runtime: FakeRuntime | undefined): PermissionMode[] {
  return runtime?.permissionModes ?? ['ask', 'allow'];
}

export class FakeInstallation {
  // How long sessions.create takes, as launching a real agent does.
  createDelay = 0;
  // The steps it says as it goes, and what it then waits on with its session listed, inactive while its agent opens.
  createSteps: string[] = [];
  createHold: Promise<void> | null = null;
  // Why a new session's agent did not open, its session kept inactive; null where it opens.
  createInactive: string | null = null;
  // How long after a session is created its agent reports the modes it offers.
  reportDelay = 0;
  agentModes: SessionMode[] = [{ id: 'default', name: 'Default', description: null }, { id: 'plan', name: 'Plan', description: 'Plans before it acts' }];
  // What each new session's agent takes in a prompt beside text.
  agentCapabilities: PromptCapabilities = { image: true, audio: false, embeddedContext: true };
  // Every notification made, and those not replaced, withdrawn or dismissed, by id, as Frontier keeps them; each id
  // withdrawn, and what making one waits on before it is kept.
  notified: { title: string; body?: string; priority: string; key?: string }[] = [];
  readonly shownNotifications = new Map<string, { title: string; body?: string; priority: string; key?: string }>();
  readonly withdrawn: string[] = [];
  notificationHold: Promise<void> | null = null;
  readonly store = new FakeStore();
  readonly sessionMap = new Map<string, FakeSession>();
  runtimes: FakeRuntime[] = [];
  // Why a star is not kept, where it is not.
  favoriteFailure = '';
  workers: { id: string; title: string; connected: boolean }[] = [];
  projects: FakeProject[] = [];
  // Where each conversation began, by the agent's own id for it, as a session resuming it works there again.
  readonly conversations = new Map<string, FakePlace>();
  // Ended sessions, which Frontier keeps, with their files, until they are deleted.
  readonly endedSessions = new Map<string, FakeSession>();
  readonly calls: { method: string; input: unknown }[] = [];
  readonly createOptions: SessionCreateOptions[] = [];
  readonly ended: string[] = [];
  // Whether this Frontier is of a build that passes over a branch that exists.
  beforeBranches = false;
  readonly deleted: string[] = [];
  createFailure: Failure | { ok: false; unavailable: true; message: string } | null = null;
  endFailure: Failure | { ok: false; unavailable: true; message: string } | null = null;
  clock = Date.parse('2026-11-17T12:00:00Z');
  agent: Agent = (session, turnId) => {
    session.emit({ type: 'text', id: `${turnId}-text`, delta: 'Done.', partial: false, text: 'Done.', timestamp: this.now() });
    session.finish(turnId);
  };
  private counter = 0;
  readonly sessionChanges = listeners<{ id: string; kind: 'added' | 'changed' | 'removed' }>();
  readonly runtimeChanges = listeners<{ id: string; kind: 'added' | 'changed' | 'removed' }>();
  readonly workerChanges = listeners<{ id: string; kind: 'added' | 'changed' | 'removed' }>();
  readonly projectChanges = listeners<{ id: string; kind: 'added' | 'changed' | 'removed' }>();
  host: HostRegistration | null = null;
  // What the worker holds, by each file's absolute path, and each path a read asked for.
  files: Record<string, FakeFile> = {};
  readonly reads: string[] = [];
  // Why the worker refuses every path of a session's directory, as where it is gone from the worker; null where it
  // reads.
  filesUnreachable: string | null = null;

  now(): number {
    this.clock += 1000;
    return this.clock;
  }

  // A project a person adds in Projects, told through projects.onChanged.
  addProject(id: string, workerId: string, directory: string): void {
    this.projects.push(fakeProject(id, workerId, directory));
    queueMicrotask(() => this.projectChanges.emit({ id, kind: 'added' }));
  }

  changed(kind: 'session', id: string, change: 'added' | 'changed' | 'removed' = 'changed'): void {
    if (kind === 'session') queueMicrotask(() => this.sessionChanges.emit({ id, kind: change }));
  }

  private runtimeObject(runtime: FakeRuntime) {
    return {
      id: runtime.id,
      title: runtime.title,
      options: runtime.options ?? [],
      permissionModes: [...permissionModesOf(runtime)],
      on: (workerId: string): RuntimeOnWorker | null => {
        const report = runtime.reports[workerId];
        return report ? { workerId, ...report } : null;
      },
    };
  }

  private workerObject(worker: { id: string; title: string; connected: boolean }) {
    return { id: worker.id, title: () => worker.title, isConnected: () => worker.connected };
  }

  // A project as it was read, as Frontier answers one.
  private projectObject(project: FakeProject) {
    return {
      id: project.id, name: project.name, workerId: project.workerId, directory: project.directory, base: 'main',
      setupCommands: [...(project.setupCommands ?? [])], teardownCommands: [], runCommands: [], sparsePaths: [],
      workspaces: structuredClone(project.workspaces), problem: project.problem ?? null,
    };
  }

  context(translations: Record<string, string>, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const installation = this;
    const ok = <T>(value: T): Result<T> => ({ ok: true, value });
    return {
      applicationId: 'github.com/frontierengineer/application-chat',
      translate: (token: string, values: Record<string, string | number> = {}) => (translations[token] ?? token).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)),
      store: this.store,
      logger: { debug: async () => {}, info: async () => {}, warn: async () => {}, error: async () => {} },
      notifications: {
        // One made with the key of an earlier one of the same maker takes its place.
        create: async (notification: { title: string; body?: string; priority: string; key?: string }) => {
          installation.notified.push(notification);
          const id = `notification-${installation.notified.length}`;
          if (installation.notificationHold) await installation.notificationHold;
          for (const [shownId, shown] of installation.shownNotifications) if (notification.key !== undefined && shown.key === notification.key) installation.shownNotifications.delete(shownId);
          installation.shownNotifications.set(id, notification);
          return ok({ id });
        },
        // One this application made is withdrawn; one already dismissed answers done; another maker's is refused.
        delete: async (id: string) => {
          installation.withdrawn.push(id);
          const made = Number(/^notification-(\d+)$/.exec(id)?.[1] ?? 0);
          if (made < 1 || made > installation.notified.length) return notFound(`This application made no notification ${id}.`);
          installation.shownNotifications.delete(id);
          return ok(undefined);
        },
      },
      sessions: {
        async create(options: SessionCreateOptions, onProgress: (step: string) => void = () => undefined) {
          installation.createOptions.push(options);
          for (const step of installation.createSteps) onProgress(step);
          if (installation.createDelay > 0) await new Promise((resolve) => setTimeout(resolve, installation.createDelay));
          if (installation.createFailure) return installation.createFailure;
          const runtime = installation.runtimes.find((entry) => entry.id === options.runtimeId);
          if (!runtime?.reports[options.workerId]?.ready) return { ok: false, unavailable: true, message: `${runtime?.title ?? 'The runtime'} is not ready on this worker.` };
          const refused = (field: string, message: string): Failure => ({ ok: false, retriable: false, field, message });
          if (options.projectId && options.workspaceId) return refused('projectId', 'Name a project or a workspace, not both.');
          if (options.agentSessionId && (options.projectId || options.workspaceId)) return refused('projectId', 'A session resuming a conversation works where it began.');
          if (options.permissionMode !== undefined && !permissionModesOf(runtime).includes(options.permissionMode)) return refused('permissionMode', `${runtime.title} does not offer ${options.permissionMode}.`);
          const id = `session-${installation.counter + 1}`;
          let place: FakePlace = { projectId: null, workspaceId: null, directory: `/home/me/.frontier/workspaces/${id}`, branch: null };
          let joined: FakeWorkspace | null = null;
          if (options.agentSessionId) {
            place = installation.conversations.get(options.agentSessionId) ?? place;
            joined = installation.projects.flatMap((project) => project.workspaces).find((workspace) => workspace.id === place.workspaceId) ?? null;
          } else if (options.projectId) {
            const project = installation.projects.find((entry) => entry.id === options.projectId);
            if (!project || project.workerId !== options.workerId) return refused('projectId', `No project ${options.projectId} is on ${options.workerId}.`);
            if (options.branch !== undefined && !installation.beforeBranches) {
              if (options.workName !== undefined) return refused('branch', 'Name a branch or a work name, not both.');
              if (project.workspaces.some((workspace) => workspace.branch === options.branch)) return refused('branch', `${options.branch} is checked out already.`);
              if (!project.branches?.includes(options.branch)) return refused('branch', `${project.name} has no branch ${options.branch}.`);
            }
            const branch = options.branch !== undefined && !installation.beforeBranches ? options.branch : branchOf(project, options.workName);
            joined = { id: `${project.id}:${branch}`, kind: 'worktree', directory: `/worktrees/${project.id}/${branch}`, branch, sessionIds: [], state: 'ready', problem: null };
            project.workspaces.push(joined);
            place = { projectId: project.id, workspaceId: joined.id, directory: joined.directory, branch };
          } else if (options.workspaceId) {
            const project = installation.projects.find((entry) => entry.workspaces.some((workspace) => workspace.id === options.workspaceId));
            joined = project?.workspaces.find((workspace) => workspace.id === options.workspaceId) ?? null;
            if (!project || !joined || project.workerId !== options.workerId) return refused('workspaceId', `No workspace ${options.workspaceId} is on ${options.workerId}.`);
            place = { projectId: project.id, workspaceId: joined.id, directory: joined.directory, branch: joined.branch };
          }
          installation.counter += 1;
          const session = new FakeSession(installation, id, options, place);
          session.capabilities = { ...installation.agentCapabilities };
          installation.sessionMap.set(session.id, session);
          joined?.sessionIds.push(session.id);
          if (session.agentId !== null && !installation.conversations.has(session.agentId)) installation.conversations.set(session.agentId, place);
          installation.changed('session', session.id, 'added');
          if (installation.createHold !== null) {
            session.active = false;
            session.reason = 'its Agent is opening';
            await installation.createHold;
          }
          session.active = installation.createInactive === null;
          session.reason = installation.createInactive;
          installation.changed('session', session.id);
          setTimeout(() => { if (installation.agentModes.length > 0) session.report(installation.agentModes, installation.agentModes[0]!.id); }, installation.reportDelay);
          return ok(session);
        },
        async list() { return ok([...installation.sessionMap.values()]); },
        async get(id: string) {
          const session = installation.sessionMap.get(id) ?? installation.endedSessions.get(id);
          return session ? ok(session) : notFound(`There is no session ${id}.`);
        },
        async end(id: string) {
          const session = installation.sessionMap.get(id);
          if (!session) return notFound(`There is no session ${id}.`);
          if (installation.endFailure) return installation.endFailure;
          // A request its agent held goes with the agent.
          for (const request of [...session.held]) session.settle(request.requestId, 'gone');
          installation.sessionMap.delete(id);
          session.active = false;
          session.reason = 'it was ended: its Agent is stopped and its conversation kept, to resume on a fresh Session';
          installation.endedSessions.set(id, session);
          installation.ended.push(id);
          installation.changed('session', id, 'removed');
          return ok(undefined);
        },
        async delete(id: string) {
          if (!installation.endedSessions.delete(id)) return notFound(`There is no ended session ${id}.`);
          installation.deleted.push(id);
          return ok(undefined);
        },
        onChanged: (handler: Handler<{ id: string; kind: 'added' | 'changed' | 'removed' }>) => installation.sessionChanges.add(handler),
      },
      runtimes: {
        async list() { return ok(installation.runtimes.map((runtime) => installation.runtimeObject(runtime))); },
        async get(id: string) {
          const runtime = installation.runtimes.find((entry) => entry.id === id);
          return runtime ? ok(installation.runtimeObject(runtime)) : notFound(`There is no runtime ${id}.`);
        },
        async setFavorite(id: string, modelId: string, favorite: boolean) {
          if (installation.favoriteFailure) return { ok: false as const, retriable: true, message: installation.favoriteFailure };
          installation.star(id, modelId, favorite);
          return ok(undefined);
        },
        onChanged: (handler: Handler<{ id: string; kind: 'added' | 'changed' | 'removed' }>) => installation.runtimeChanges.add(handler),
      },
      workers: {
        async list() { return ok(installation.workers.map((worker) => installation.workerObject(worker))); },
        async get(id: string) {
          const worker = installation.workers.find((entry) => entry.id === id);
          return worker ? ok(installation.workerObject(worker)) : notFound('No such worker.');
        },
        onChanged: (handler: Handler<{ id: string; kind: 'added' | 'changed' | 'removed' }>) => installation.workerChanges.add(handler),
      },
      projects: {
        async list() { return ok(installation.projects.map((project) => installation.projectObject(project))); },
        async get(id: string) {
          const project = installation.projects.find((entry) => entry.id === id);
          return project ? ok(installation.projectObject(project)) : notFound(`There is no project ${id}.`);
        },
        async readRepository(workerId: string, directory: string) {
          const project = installation.projects.find((entry) => entry.workerId === workerId && entry.directory === directory);
          return ok({ directory, isRepository: true, defaultBranch: 'main', branches: [...(project?.branches ?? [])] });
        },
        onChanged: (handler: Handler<{ id: string; kind: 'added' | 'changed' | 'removed' }>) => installation.projectChanges.add(handler),
      },
      agentDefinitions: { async list() { return ok([{ id: 'default', title: 'Default' }, { id: 'reviewer', title: 'Reviewer' }]); } },
      methods: {
        async call(applicationId: string, methodId: string, input: Record<string, unknown>) {
          installation.calls.push({ method: methodId, input });
          const method = installation.host?.methods?.[methodId];
          if (!method || !('call' in method)) return { ok: false, unavailable: true, message: 'No such method.' };
          const answer = await method.call(installation.context(translations) as never, input);
          if (answer && typeof answer === 'object' && 'ok' in answer && answer.ok === false) return answer;
          return ok(answer);
        },
        async subscribe() { return { ok: false, unavailable: true, message: 'No subscriptions here.' }; },
      },
      ...extra,
    };
  }

  // A model starred or unstarred, from this Surface or another.
  star(id: string, modelId: string, favorite: boolean): void {
    const runtime = this.runtimes.find((entry) => entry.id === id);
    for (const report of Object.values(runtime?.reports ?? {})) {
      report.models = report.models.map((model) => ({ ...model, versions: model.versions.map((version) => (version.id === modelId ? { ...version, favorite } : version)) }));
    }
    this.runtimeChanges.emit({ id, kind: 'changed' });
  }

  addRuntime(id: string, title: string, workerIds: string[], models: AvailableModel[] = []): void {
    this.runtimes.push({ id, title, reports: Object.fromEntries(workerIds.map((workerId) => [workerId, { ready: true, reason: null, models }])) });
  }
}

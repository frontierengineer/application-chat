import type {
  Failure,
  MethodCallContext,
  PromptContentPart,
  Result,
  RuntimeModelSelection,
  Session,
  SessionCreateOptions,
  SessionUsage,
  Unavailable,
} from '../../../application';
import {
  type ChatProject,
  type ChatPrompt,
  type ChatRecord,
  type CreateChatOutput,
  type PromptChatOutput,
  SEEN_MILLISECONDS,
  chatKey,
  keptUsage,
  latestUsage,
  newId,
  seenKey,
  startsAfresh,
  titleFrom,
} from '../shared.ts';
import { losesRules, spokenPrompt } from '../spoken.ts';
import { failure, text } from '../text.ts';

type Answer<T> = T | Failure | Unavailable;

const partTypes = new Set(['text', 'image', 'audio', 'resource_link', 'resource_text', 'resource_blob']);

function t(context: MethodCallContext, token: string, values: Record<string, string | number> = {}): string {
  return text(context, token, values);
}

function bad(context: MethodCallContext, field: string, token: string): Failure {
  return failure(t(context, token), false, field);
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined | null {
  const value = input[key];
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'string' ? value : null;
}

function requiredString(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function readPrompt(value: unknown): ChatPrompt | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (!Array.isArray(value) || value.length === 0) return null;
  for (const part of value) {
    if (!part || typeof part !== 'object' || !partTypes.has((part as { type?: string }).type ?? '')) return null;
  }
  return value as PromptContentPart[];
}

function readModel(value: unknown): RuntimeModelSelection | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return null;
  const model = value as { modelId?: unknown; settings?: unknown };
  if (typeof model.modelId !== 'string' || model.modelId === '') return null;
  if (model.settings !== undefined && (model.settings === null || typeof model.settings !== 'object')) return null;
  return model.settings === undefined ? { modelId: model.modelId } : { modelId: model.modelId, settings: model.settings as RuntimeModelSelection['settings'] };
}

async function loadChat(context: MethodCallContext, chatId: unknown): Promise<Answer<{ chat: ChatRecord; revision: string }>> {
  if (typeof chatId !== 'string' || chatId === '') return bad(context, 'chatId', 'error.chat_id_required');
  const entry = await context.store.getJsonEntry<ChatRecord>(chatKey(chatId));
  if (!entry.ok) return entry;
  if (entry.value === null) return failure(t(context, 'error.no_such_chat', { chatId }), false, 'chatId');
  return { chat: entry.value.value, revision: entry.value.revision };
}

async function save(context: MethodCallContext, chat: ChatRecord, revision: string | null): Promise<Result<{ revision: string }>> {
  return context.store.putJsonEntry({ key: chatKey(chat.id), value: chat, revision });
}

async function update(context: MethodCallContext, chatId: string, change: (chat: ChatRecord) => ChatRecord): Promise<Result<ChatRecord>> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const loaded = await loadChat(context, chatId);
    if ('ok' in loaded) return loaded;
    const next = change(loaded.chat);
    if (next === loaded.chat) return { ok: true, value: next };
    const saved = await save(context, next, loaded.revision);
    if (saved.ok) return { ok: true, value: next };
    if (saved.unavailable || !saved.retriable) return saved;
  }
  return failure(t(context, 'error.busy_chat'), true);
}

function agentSessionOf(session: Session, previous: string | null): string | null {
  return session.agentSessionId() ?? previous;
}

async function sessionOf(context: MethodCallContext, chat: ChatRecord): Promise<Result<Session> | null> {
  if (chat.sessionId === null) return null;
  const got = await context.sessions.get(chat.sessionId);
  if (got.ok || got.unavailable || got.retriable) return got;
  return null;
}

// What a session of the chat is created with. One that resumes the chat's conversation works where that conversation
// began, so it names no project or workspace. Otherwise it works in the chat's workspace once the chat has one, in a
// new worktree of the chat's project, its branch named from the work name, until then, or else in a folder of its own.
function sessionOptions(chat: ChatRecord): SessionCreateOptions {
  const options: SessionCreateOptions = { runtimeId: chat.runtimeId, workerId: chat.workerId };
  const project = chat.project ?? null;
  if (chat.agentSessionId) options.agentSessionId = chat.agentSessionId;
  else if (project?.workspaceId) options.workspaceId = project.workspaceId;
  else if (project) {
    options.projectId = project.projectId;
    if (project.workName) options.workName = project.workName;
  }
  if (chat.agentDefinitionId) options.agentDefinitionId = chat.agentDefinitionId;
  if (chat.model) options.model = chat.model;
  return options;
}

// The chat's record once a session of it is made: its workspace of the project, and the worktree's branch, as the
// session says them, so every later session of the chat works there again.
function withWorkspace(chat: ChatRecord, session: Session): ChatRecord {
  const project = chat.project ?? null;
  const workspaceId = session.workspaceId();
  if (project === null || workspaceId === null) return chat;
  return { ...chat, project: { ...project, workspaceId, branch: session.branch() ?? project.branch } };
}

// Who holds a session, as the person knows it: the chat it runs, or its id when no chat of theirs runs it.
async function holderName(context: MethodCallContext, sessionId: string): Promise<string> {
  const listed = await listChats(context);
  const chat = 'ok' in listed ? undefined : listed.chats.find((entry) => entry.sessionId === sessionId);
  return chat ? t(context, 'error.holder_chat', { title: chat.title, sessionId }) : sessionId;
}

// A session the chat could not be given, in the chat's words where Frontier says which case it is: a session kept,
// inactive, after its agent did not open and the worktree made for it could not be removed is one the person must
// release and delete.
async function createFailed<F extends Failure | Unavailable>(context: MethodCallContext, failed: F): Promise<F> {
  if (failed.unavailable) return failed;
  const detail = failed.detail ?? {};
  if (detail.kind === 'stranded' && typeof detail.sessionId === 'string') {
    return { ...failed, message: t(context, 'error.stranded', { holder: await holderName(context, detail.sessionId), reason: failed.message }) };
  }
  return failed;
}

async function startSession(context: MethodCallContext, chat: ChatRecord, revision: string): Promise<Answer<{ chat: ChatRecord; session: Session }>> {
  const created = await context.sessions.create(sessionOptions(chat));
  if (!created.ok) return createFailed(context, created);
  const next: ChatRecord = {
    ...withWorkspace(chat, created.value),
    sessionId: created.value.id,
    releasedAt: null,
    agentSessionId: agentSessionOf(created.value, chat.agentSessionId),
  };
  const saved = await save(context, next, revision);
  if (saved.ok) return { chat: next, session: created.value };
  await context.sessions.release(created.value.id);
  if (saved.unavailable || !saved.retriable) return saved;
  const again = await loadChat(context, chat.id);
  if ('ok' in again) return again;
  const live = await sessionOf(context, again.chat);
  if (live && live.ok) return { chat: again.chat, session: live.value };
  return failure(t(context, 'error.busy_chat'), true);
}

// The turns a chat's agent was sent, followed to their end, so the person hears of one that ends while no view
// shows the chat: the agent then waits on them. started is the last turn the agent began, rulesTurn one that waits
// with the rules for real time in it, which the agent holds only once it begins, and freshTurn one whose prompt starts
// the conversation afresh, which it does only then too. usageKept settles once all the turns said of usage is written.
interface FollowedTurns {
  started: string | null;
  // The turn that carries the rules for real time, and the last one that failed.
  rulesTurn: string | null;
  failedTurn: string | null;
  freshTurn: string | null;
  usageKept: Promise<void>;
  unsubscribe(): void;
}

const followed = new Map<string, FollowedTurns>();

function followTurns(context: MethodCallContext, chatId: string, session: Session): FollowedTurns {
  const key = `${chatId} ${session.id}`;
  const known = followed.get(key);
  if (known) return known;
  const turns: FollowedTurns = { started: null, rulesTurn: null, failedTurn: null, freshTurn: null, usageKept: Promise.resolve(), unsubscribe() {} };
  followed.set(key, turns);
  const subscription = session.watchTurns((event) => {
    if (event.type === 'turn.started') {
      turns.started = event.turnId;
      if (turns.rulesTurn === event.turnId) void rulesHeld(context, chatId, session, turns, event.turnId);
      if (turns.freshTurn === event.turnId) keepUsage(context, chatId, session, turns, null);
    }
    if (event.type !== 'turn.finished') return;
    if (event.error !== null) {
      turns.failedTurn = event.turnId;
      // An agent may not hold what a turn that failed told it, so the next spoken turn carries the rules again.
      if (turns.rulesTurn === event.turnId) void update(context, chatId, (current) => ({ ...current, spokenRules: null }));
    }
    if (event.usage !== null) keepUsage(context, chatId, session, turns, event.usage);
    void notifyFinished(context, chatId, event.stopReason, event.error);
  });
  turns.unsubscribe = () => subscription.unsubscribe();
  return turns;
}

function unfollow(chatId: string, sessionId: string | null): void {
  if (sessionId === null) return;
  followed.get(`${chatId} ${sessionId}`)?.unsubscribe();
  followed.delete(`${chatId} ${sessionId}`);
}

async function notifyFinished(context: MethodCallContext, chatId: string, stopReason: string | null, error: string | null): Promise<void> {
  const seen = await context.store.getJson<{ at: number }>(seenKey(chatId));
  if (seen.ok && seen.value && Date.now() - seen.value.at < SEEN_MILLISECONDS) return;
  const loaded = await loadChat(context, chatId);
  if ('ok' in loaded) return;
  const done = stopReason === 'end_turn';
  const created = await context.notifications.create({
    title: t(context, done ? 'notify.finished' : 'notify.stopped', { title: loaded.chat.title }),
    body: error ?? t(context, done ? 'notify.finished_body' : 'notify.stopped_body'),
    priority: 'normal',
    key: chatId,
  });
  if (!created.ok) void context.logger.warn('A finished turn was not notified', { chatId, reason: created.message });
}

// The conversation the rules for real time are held in: the agent's own id for it, so a chat resumed on another session
// still holds them and one whose agent began afresh does not.
function conversationOf(session: Session, chat: ChatRecord): string {
  return agentSessionOf(session, chat.agentSessionId) ?? session.id;
}

async function rulesHeld(context: MethodCallContext, chatId: string, session: Session, turns: FollowedTurns, turnId: string): Promise<void> {
  await update(context, chatId, (current) => (turns.failedTurn === turnId ? current : { ...current, spokenRules: { agentSessionId: conversationOf(session, current), contextUsed: 0 } }));
}

// Keeps on the chat's record what a turn reported, or null once one starts the conversation afresh. Each is written
// after the one before it, as a write that has to be made again, where a view or a prompt wrote the record first, would
// otherwise put an older report over a newer one.
function keepUsage(context: MethodCallContext, chatId: string, session: Session, turns: FollowedTurns, reported: SessionUsage | null): void {
  turns.usageKept = turns.usageKept
    .then(async () => {
      const kept = await update(context, chatId, (chat) => (chat.sessionId !== session.id ? chat : reported === null ? { ...chat, usage: null } : withReport(chat, session, reported)));
      if (!kept.ok) void context.logger.warn('What a turn used was not kept on its chat', { chatId, reason: kept.message });
    })
    .catch((thrown: unknown) => void context.logger.warn('What a turn used was not kept on its chat', { chatId, reason: String(thrown) }));
}

// A conversation's context only grows until the agent compacts it, so a report of less than half the most it has held
// says the rules for real time may be gone, and the next spoken turn carries them again. Zero is no report: an agent
// gives it for a turn it did not count.
function withReport(chat: ChatRecord, session: Session, reported: SessionUsage): ChatRecord {
  const { contextUsed, costAmount } = reported;
  if (contextUsed <= 0 && costAmount === null) return chat;
  const current: ChatRecord = { ...chat, agentSessionId: agentSessionOf(session, chat.agentSessionId) };
  const next: ChatRecord = { ...current, usage: { ...latestUsage(keptUsage(current), reported), agentSessionId: conversationOf(session, current) } };
  const rules = chat.spokenRules;
  if (rules && contextUsed > 0) next.spokenRules = contextUsed < rules.contextUsed / 2 ? null : { ...rules, contextUsed: Math.max(contextUsed, rules.contextUsed) };
  return next;
}

async function send(context: MethodCallContext, chat: ChatRecord, session: Session, prompt: ChatPrompt, spoken: boolean): Promise<Answer<PromptChatOutput>> {
  const turns = followTurns(context, chat.id, session);
  const rules = spoken && chat.spokenRules?.agentSessionId !== conversationOf(session, chat);
  const receipt = await session.prompt({ prompt: spoken ? spokenPrompt(prompt, rules) : prompt });
  if (!receipt.ok) return receipt;
  const { turnId, queued } = receipt.value;
  // A queued turn may be cancelled or replaced before the agent has it, so the rules in it count once it starts, and
  // those of any turn no longer count once it fails.
  const waits = queued && turns.started !== turnId;
  if (rules && !losesRules(prompt)) turns.rulesTurn = turnId;
  if (startsAfresh(prompt)) {
    turns.freshTurn = turnId;
    if (turns.started === turnId) keepUsage(context, chat.id, session, turns, null);
  }
  await update(context, chat.id, (current) => ({
    ...current,
    lastPromptAt: Date.now(),
    agentSessionId: agentSessionOf(session, current.agentSessionId),
    starting: null,
    startFailure: null,
    ...(rules && !waits && turns.failedTurn !== turnId ? { spokenRules: { agentSessionId: conversationOf(session, current), contextUsed: 0 } } : {}),
    ...(losesRules(prompt) ? { spokenRules: null } : {}),
  }));
  return { sessionId: session.id, turnId, queued };
}

// A start that has run for ten minutes is taken as lost, as when the Host restarted under it, and may be made again.
function stillStarting(chat: ChatRecord): boolean {
  return Boolean(chat.starting) && Date.now() - (chat.starting?.since ?? 0) < 600_000;
}

function wantsWait(input: Record<string, unknown>): boolean {
  return input.wait !== false;
}

export async function createChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<CreateChatOutput>> {
  const runtimeId = requiredString(input, 'runtimeId');
  if (runtimeId === null) return bad(context, 'runtimeId', 'error.runtime_required');
  const workerId = requiredString(input, 'workerId');
  if (workerId === null) return bad(context, 'workerId', 'error.worker_required');
  const title = optionalString(input, 'title');
  if (title === null) return bad(context, 'title', 'error.title_text');
  const agentDefinitionId = optionalString(input, 'agentDefinitionId');
  if (agentDefinitionId === null) return bad(context, 'agentDefinitionId', 'error.id_text');
  const model = readModel(input.model);
  if (model === null) return bad(context, 'model', 'error.model_shape');
  const projectId = optionalString(input, 'projectId');
  if (projectId === null) return bad(context, 'projectId', 'error.id_text');
  const workspaceId = optionalString(input, 'workspaceId');
  if (workspaceId === null) return bad(context, 'workspaceId', 'error.id_text');
  if (projectId !== undefined && workspaceId !== undefined) return bad(context, 'projectId', 'error.project_and_workspace');
  const workName = optionalString(input, 'workName');
  if (workName === null) return bad(context, 'workName', 'error.work_name_text');
  if (workName !== undefined && projectId === undefined) return bad(context, 'workName', 'error.work_name_without_project');
  const prompt = input.prompt === undefined || input.prompt === '' ? undefined : readPrompt(input.prompt);
  if (prompt === null) return bad(context, 'prompt', 'error.prompt_shape');
  // A view that opened the new chat's tab before it started names the id, so the tab is the chat's own.
  const chatId = optionalString(input, 'chatId');
  if (chatId === null || (chatId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(chatId))) return bad(context, 'chatId', 'error.chat_id_shape');

  const runtime = await context.runtimes.get(runtimeId);
  if (!runtime.ok) return runtime.unavailable ? runtime : failure(t(context, 'error.no_such_runtime', { runtimeId }), false, 'runtimeId');

  const project = await projectOf(context, workerId, projectId, workspaceId, workName);
  if (project !== null && 'ok' in project) return project;

  const chat: ChatRecord = {
    id: chatId ?? newId(),
    title: title ?? titleFrom(prompt, t(context, 'chat.untitled', { runtime: runtime.value.title })),
    runtimeId,
    workerId,
    project,
    model: model ?? null,
    agentDefinitionId: agentDefinitionId ?? null,
    sessionId: null,
    agentSessionId: null,
    createdAt: Date.now(),
    lastPromptAt: null,
    releasedAt: null,
    starting: { since: Date.now(), prompt: prompt ?? null },
    startFailure: null,
  };
  const saved = await save(context, chat, null);
  if (!saved.ok) return chatId !== undefined && !saved.unavailable && saved.retriable ? bad(context, 'chatId', 'error.chat_exists') : saved;
  const started = firstStart(context, chat, prompt);
  if (!wantsWait(input)) {
    void started;
    return { chatId: chat.id, sessionId: null, turn: null };
  }
  const outcome = await started;
  if ('ok' in outcome) {
    // A caller that waited hears the failure itself, so nothing is left behind for it.
    await context.store.delete(chatKey(chat.id));
    return outcome;
  }
  return { chatId: chat.id, ...outcome };
}

// The project a new chat works in, as the caller named it: a new worktree of a project, or a workspace of one to share,
// on the chat's worker; null for neither, the chat then working in a folder of its own.
async function projectOf(
  context: MethodCallContext,
  workerId: string,
  projectId: string | undefined,
  workspaceId: string | undefined,
  workName: string | undefined,
): Promise<ChatProject | Failure | Unavailable | null> {
  if (projectId !== undefined) {
    const found = await context.projects.get(projectId);
    if (!found.ok) return found.unavailable || found.retriable ? found : failure(t(context, 'error.no_such_project'), false, 'projectId');
    if (found.value.workerId !== workerId) return failure(t(context, 'error.project_elsewhere'), false, 'projectId');
    return { projectId: found.value.id, title: found.value.name, workspaceId: null, branch: null, workName: workName ?? null };
  }
  if (workspaceId === undefined) return null;
  const listed = await context.projects.list();
  if (!listed.ok) return listed;
  for (const found of listed.value) {
    const workspace = found.workspaces.find((entry) => entry.id === workspaceId);
    if (workspace === undefined) continue;
    if (found.workerId !== workerId) return failure(t(context, 'error.workspace_elsewhere'), false, 'workspaceId');
    return { projectId: found.id, title: found.name, workspaceId: workspace.id, branch: workspace.branch, workName: null };
  }
  return failure(t(context, 'error.no_such_workspace'), false, 'workspaceId');
}

// Starts the chat's session, in its project if it has one, and sends its first prompt, keeping each step on the
// record, so a view that did not wait follows it there; a step that fails is kept on the record as the start's failure,
// worded as createFailed words it.
async function firstStart(
  context: MethodCallContext,
  chat: ChatRecord,
  prompt: ChatPrompt | undefined,
): Promise<Answer<{ sessionId: string; turn: { turnId: string; queued: boolean } | null }>> {
  const options = sessionOptions(chat);
  const created = await context.sessions.create(options);
  if (!created.ok) return startFailed(context, chat.id, await createFailed(context, created));
  const session = created.value;
  const recorded = await update(context, chat.id, (current) => ({
    ...withWorkspace(current, session),
    sessionId: session.id,
    agentSessionId: agentSessionOf(session, current.agentSessionId),
    starting: prompt === undefined ? null : current.starting,
    startFailure: null,
  }));
  if (!recorded.ok) {
    await context.sessions.release(session.id);
    return startFailed(context, chat.id, recorded);
  }
  if (prompt === undefined) return { sessionId: session.id, turn: null };
  const sent = await send(context, recorded.value, session, prompt, false);
  if ('ok' in sent) return startFailed(context, chat.id, sent);
  return { sessionId: session.id, turn: { turnId: sent.turnId as string, queued: sent.queued } };
}

async function startFailed<F extends Failure | Unavailable>(context: MethodCallContext, chatId: string, failed: F): Promise<F> {
  const kept = await update(context, chatId, (current) => ({ ...current, starting: null, startFailure: failed.message }));
  if (!kept.ok) void context.logger.warn('A chat did not start, and that could not be kept on it', { chatId, reason: failed.message, keeping: kept.message });
  return failed;
}

export async function promptChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<PromptChatOutput>> {
  const prompt = readPrompt(input.prompt);
  if (prompt === null) return bad(context, 'prompt', 'error.prompt_shape');
  const spoken = input.spoken === true;
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const live = await sessionOf(context, loaded.chat);
  if (live && !live.ok) return live;
  if (live && live.ok) return send(context, loaded.chat, live.value, prompt, spoken);
  if (stillStarting(loaded.chat)) return failure(t(context, 'error.starting'), true);
  const started = restart(context, loaded.chat.id, prompt, spoken);
  if (!wantsWait(input)) {
    void started;
    return { sessionId: null, turnId: null, queued: true };
  }
  return started;
}

// Starts a released chat again on a fresh session that continues its conversation, then sends the prompt, if any;
// the record says it is starting meanwhile, and keeps why when it does not.
async function restart(context: MethodCallContext, chatId: string, prompt: ChatPrompt | null, spoken: boolean): Promise<Answer<PromptChatOutput>> {
  const marked = await update(context, chatId, (current) => ({ ...current, starting: { since: Date.now(), prompt }, startFailure: null }));
  if (!marked.ok) return marked;
  const loaded = await loadChat(context, chatId);
  if ('ok' in loaded) return startFailed(context, chatId, loaded);
  const live = await sessionOf(context, loaded.chat);
  const started = live && live.ok ? { chat: loaded.chat, session: live.value } : await startSession(context, loaded.chat, loaded.revision);
  if ('ok' in started) return startFailed(context, chatId, started);
  if (prompt === null) {
    const done = await update(context, chatId, (current) => ({ ...current, starting: null }));
    if (!done.ok) return done;
    return { sessionId: started.session.id, turnId: null, queued: false };
  }
  const sent = await send(context, started.chat, started.session, prompt, spoken);
  if ('ok' in sent) return startFailed(context, chatId, sent);
  return sent;
}

export async function resumeChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ sessionId: string | null }>> {
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const live = await sessionOf(context, loaded.chat);
  if (live && !live.ok) return live;
  if (live && live.ok) return { sessionId: live.value.id };
  if (stillStarting(loaded.chat)) return failure(t(context, 'error.starting'), true);
  const started = restart(context, loaded.chat.id, null, false);
  if (!wantsWait(input)) {
    void started;
    return { sessionId: null };
  }
  const outcome = await started;
  if ('ok' in outcome) return outcome;
  return { sessionId: outcome.sessionId };
}

export async function releaseChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ released: boolean }>> {
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const chat = loaded.chat;
  let agentSessionId = chat.agentSessionId;
  unfollow(chat.id, chat.sessionId);
  if (chat.sessionId !== null) {
    const live = await sessionOf(context, chat);
    if (live && live.ok) agentSessionId = agentSessionOf(live.value, agentSessionId);
    if (live && !live.ok) return live;
    if (live && live.ok) {
      const released = await context.sessions.release(chat.sessionId);
      if (!released.ok) return released;
    }
  }
  const updated = await update(context, chat.id, (current) => ({
    ...current,
    sessionId: null,
    agentSessionId,
    releasedAt: current.releasedAt ?? Date.now(),
    starting: null,
  }));
  if (!updated.ok) return updated;
  return { released: chat.sessionId !== null };
}

export async function removeChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ removed: boolean }>> {
  const released = await releaseChat(context, input);
  if (released && 'ok' in released) return released;
  const removed = await context.store.delete(chatKey(input.chatId as string));
  if (!removed.ok) return removed;
  return { removed: true };
}

export async function listChats(context: MethodCallContext): Promise<Answer<{ chats: ChatRecord[] }>> {
  const keys = await context.store.list('chats/');
  if (!keys.ok) return keys;
  const chats: ChatRecord[] = [];
  for (const key of keys.value) {
    const chat = await context.store.getJson<ChatRecord>(key);
    if (!chat.ok) return chat;
    if (chat.value) chats.push(chat.value);
  }
  chats.sort((a, b) => (b.lastPromptAt ?? b.createdAt) - (a.lastPromptAt ?? a.createdAt));
  return { chats };
}

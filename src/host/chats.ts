import type {
  Failure,
  FieldValues,
  MethodCallContext,
  PermissionMode,
  PermissionRequest,
  PromptContentPart,
  Result,
  RuntimeModelSelection,
  Session,
  SessionCreateOptions,
  SessionUsage,
  Unavailable,
} from '../../../application';
import { type Attachment, buildPrompt } from '../attachments.ts';
import {
  type ChatProject,
  type ChatPrompt,
  type ChatRecord,
  type ListedChat,
  type CreateChatOutput,
  type PromptChatOutput,
  chatKey,
  isPermissionMode,
  keptUsage,
  latestUsage,
  newId,
  promptText,
  startsAfresh,
  sessionName,
  titleFrom,
  type UnsentPrompt,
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

// Files attached to a prompt, each a name, a media type ('' where none is known) and its bytes; undefined for none, or
// null for what is not files.
function readAttachments(value: unknown): Attachment[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return null;
  const files: Attachment[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return null;
    const { name, type, data } = entry as { name?: unknown; type?: unknown; data?: unknown };
    if (typeof name !== 'string' || name === '' || typeof type !== 'string' || !(data instanceof Uint8Array)) return null;
    files.push({ name, type, data });
  }
  return files.length === 0 ? undefined : files;
}

// A permission mode named, undefined for none, or null for what is no mode.
function readPermissionMode(value: unknown): PermissionMode | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  return isPermissionMode(value) ? value : null;
}

function readModel(value: unknown): RuntimeModelSelection | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return null;
  const model = value as { modelId?: unknown; settings?: unknown };
  if (typeof model.modelId !== 'string' || model.modelId === '') return null;
  if (model.settings !== undefined && (model.settings === null || typeof model.settings !== 'object')) return null;
  return model.settings === undefined ? { modelId: model.modelId } : { modelId: model.modelId, settings: model.settings as RuntimeModelSelection['settings'] };
}

function readRuntimeOptions(value: unknown): FieldValues | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const options = Object.entries(value);
  if (!options.every(([, option]) => typeof option === 'string' || typeof option === 'number' || typeof option === 'boolean')) return null;
  return options.length === 0 ? undefined : Object.fromEntries(options);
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
// new worktree of the chat's project, on the branch the chat names or one named from the work name, until then, or else in a folder of its own.
function sessionOptions(chat: ChatRecord): SessionCreateOptions {
  const options: SessionCreateOptions = { runtimeId: chat.runtimeId, workerId: chat.workerId };
  const name = sessionName(chat.title);
  if (name !== '') options.name = name;
  const project = chat.project ?? null;
  if (chat.agentSessionId) options.agentSessionId = chat.agentSessionId;
  else if (project?.workspaceId) options.workspaceId = project.workspaceId;
  else if (project) {
    options.projectId = project.projectId;
    if (project.onBranch) options.branch = project.onBranch;
    else if (project.workName) options.workName = project.workName;
  }
  if (chat.agentDefinitionId) options.agentDefinitionId = chat.agentDefinitionId;
  if (chat.model) options.model = chat.model;
  if (chat.permissionMode) options.permissionMode = chat.permissionMode;
  if (chat.runtimeOptions) options.runtimeOptions = chat.runtimeOptions;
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

// Who holds a session, as the person knows it: its name, or from a Frontier that names none the chat it runs, or its
// id when no chat of theirs runs it.
async function holderName(context: MethodCallContext, sessionId: string): Promise<string> {
  const held = await context.sessions.get(sessionId);
  const name = held.ok ? held.value.name?.() : undefined;
  if (name !== undefined) return t(context, 'error.holder_named', { name });
  const listed = await listChats(context);
  const chat = 'ok' in listed ? undefined : listed.chats.find((entry) => entry.sessionId === sessionId);
  return chat ? t(context, 'error.holder_chat', { title: chat.title, sessionId }) : sessionId;
}

// A session the chat could not be given, in the chat's words where Frontier says which case it is: a session kept,
// inactive, after its agent did not open and the worktree made for it could not be removed is one the person must
// end and delete.
async function createFailed<F extends Failure | Unavailable>(context: MethodCallContext, failed: F): Promise<F> {
  if (failed.unavailable) return failed;
  const detail = failed.detail ?? {};
  if (detail.kind === 'stranded' && typeof detail.sessionId === 'string') {
    return { ...failed, message: t(context, 'error.stranded', { holder: await holderName(context, detail.sessionId), reason: failed.message }) };
  }
  return failed;
}

// The starts this process drives, each a chat and when its start began: a record that says its chat is starting while
// none here does was left by a Host that stopped.
const driving = new Set<string>();

function startKey(chatId: string, since: number): string {
  return `${chatId} ${since}`;
}

// How long an agent may take to connect before its chat says that it has not yet.
const LATE_MS = 30_000;

// Creates a chat's session, keeping on the record, for every view, each step it takes and that it is late once it is;
// neither is written once it answers. An earlier Frontier says no step.
async function createSession(context: MethodCallContext, chat: ChatRecord, since: number): Promise<Result<Session>> {
  let answered = false;
  let written = Promise.resolve();
  const keep = (known: { step: string } | { late: true }): void => {
    if (answered) return;
    written = written
      .then(async () => {
        const kept = await update(context, chat.id, (current) => (current.starting?.since === since ? { ...current, starting: { ...current.starting, ...known } } : current));
        if (!kept.ok) void context.logger.warn('How far a chat has started was not kept on it', { chatId: chat.id, reason: kept.message });
      })
      .catch((thrown: unknown) => void context.logger.warn('How far a chat has started was not kept on it', { chatId: chat.id, reason: String(thrown) }));
  };
  const timer = setTimeout(() => keep({ late: true }), LATE_MS);
  const created = await context.sessions.create(sessionOptions(chat), (step) => keep({ step }));
  answered = true;
  clearTimeout(timer);
  await written;
  return created;
}

// A Frontier older than branches that exist passes over the one asked for and makes a new one, so a session on another
// branch is taken back, its worktree with it, before the agent is sent anything.
async function onAnotherBranch(context: MethodCallContext, chat: ChatRecord, session: Session): Promise<Failure | null> {
  const branch = chat.project?.onBranch;
  if (branch === undefined || chat.project?.workspaceId || chat.agentSessionId || session.branch() === branch) return null;
  await context.sessions.end(session.id);
  const deleted = await context.sessions.delete(session.id);
  if (!deleted.ok) void context.logger.warn('A session made on another branch than the one asked for was not deleted', { chatId: chat.id, sessionId: session.id, reason: deleted.message });
  return failure(t(context, 'error.branch_unsupported', { branch }), false, 'branch');
}

// Starts the chat's session and keeps it on the record. A chat ended, or started again, meanwhile keeps what it has,
// and the session made here is ended.
async function startSession(context: MethodCallContext, chat: ChatRecord, since: number): Promise<Answer<{ chat: ChatRecord; session: Session }>> {
  const created = await createSession(context, chat, since);
  if (!created.ok) return createFailed(context, created);
  const session = created.value;
  const refused = await onAnotherBranch(context, chat, session);
  if (refused !== null) return refused;
  const saved = await update(context, chat.id, (current) => (current.starting?.since !== since ? current : {
    ...withWorkspace(current, session),
    sessionId: session.id,
    releasedAt: null,
    agentSessionId: agentSessionOf(session, current.agentSessionId),
    starting: { since, prompt: current.starting.prompt },
    startFailure: null,
  }));
  if (saved.ok && saved.value.sessionId === session.id) return { chat: saved.value, session };
  await context.sessions.end(session.id);
  if (!saved.ok) return saved;
  const live = await sessionOf(context, saved.value);
  if (live && live.ok) return { chat: saved.value, session: live.value };
  return failure(t(context, 'error.busy_chat'), true);
}

// The turns a chat's agent was sent, followed to their end, and the requests it holds for the person, followed until
// each is settled. started is the last turn the agent began, rulesTurn one that waits with the rules for real time in
// it, which the agent holds only once it begins, and freshTurn one whose prompt starts the conversation afresh, which
// it does only then too. usageKept settles once all the turns said of usage is written.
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
  const permissions = followPermissions(context, chatId, session);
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
  });
  turns.unsubscribe = () => {
    subscription.unsubscribe();
    permissions.unsubscribe();
  };
  return turns;
}

// How long a request of a chat's agent waits unanswered before the person hears of it: a person watching the chat has
// answered by then, and is not pinged.
const APPROVAL_NOTICE_MS = 60_000;

// The requests a chat's agent holds for the person, each followed from when it was asked: one still waiting a minute
// on raises the chat's notification, which the next one of the session raised takes the place of, by its key. One
// handed over as Chat begins to follow the session, as after the Host restarted, counts from when it was asked. The
// request the notification tells of settled, it is withdrawn, or another that still waits a minute or more, the one
// asked last, takes its place; so is it when Chat stops following the session, as its chat is ended and its
// requests go with its agent.
function followPermissions(context: MethodCallContext, chatId: string, session: Session): { unsubscribe(): void } {
  // Requests held less than a minute, and those held longer, in the order they reached a minute.
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  const overdue = new Map<string, PermissionRequest>();
  // The request the notification tells of, and the id Frontier gave it, null where it was not made.
  let shown: { requestId: string; id: Promise<string | null> } | null = null;
  const raise = (request: PermissionRequest): void => {
    overdue.set(request.requestId, request);
    shown = { requestId: request.requestId, id: notifyApproval(context, chatId, session.id, request) };
  };
  const withdraw = (): void => {
    const id = shown?.id;
    shown = null;
    void id?.then((made) => (made === null ? undefined : withdrawApproval(context, chatId, made)));
  };
  const subscription = session.watchPermissions((event) => {
    if (event.type === 'permission.settled') {
      clearTimeout(waiting.get(event.requestId));
      waiting.delete(event.requestId);
      overdue.delete(event.requestId);
      if (shown?.requestId !== event.requestId) return;
      const next = [...overdue.values()].at(-1);
      if (next) raise(next);
      else withdraw();
      return;
    }
    const { request } = event;
    if (waiting.has(request.requestId) || overdue.has(request.requestId)) return;
    const wait = request.askedAt + APPROVAL_NOTICE_MS - Date.now();
    if (wait <= 0) {
      raise(request);
      return;
    }
    waiting.set(request.requestId, setTimeout(() => {
      waiting.delete(request.requestId);
      raise(request);
    }, wait));
  });
  return {
    unsubscribe() {
      subscription.unsubscribe();
      for (const timer of waiting.values()) clearTimeout(timer);
      waiting.clear();
      overdue.clear();
      withdraw();
    },
  };
}

// The person hears that the chat waits on them, as Frontier's spec has an Application whose agent stops for a person's
// answer do: titled by the chat, its body the agent's own words for what it asks to do. Answers the notification's id,
// or null where none was made, as for a chat removed meanwhile, or on another session.
async function notifyApproval(context: MethodCallContext, chatId: string, sessionId: string, request: PermissionRequest): Promise<string | null> {
  const loaded = await loadChat(context, chatId);
  if ('ok' in loaded || loaded.chat.sessionId !== sessionId) return null;
  const raised = await context.notifications.create({
    title: t(context, 'notification.approval', { title: loaded.chat.title }),
    body: markdownText(request.title),
    priority: 'normal',
    key: `permission:${sessionId}`,
  });
  if (raised.ok) return raised.value.id;
  void context.logger.warn('A chat waiting for approval was not notified', { chatId, reason: raised.message });
  return null;
}

// Nothing waits on the person any more. One the person dismissed already answers done.
async function withdrawApproval(context: MethodCallContext, chatId: string, id: string): Promise<void> {
  const withdrawn = await context.notifications.delete(id);
  if (!withdrawn.ok) void context.logger.warn('A notification of a chat waiting for approval was not withdrawn', { chatId, notificationId: id, reason: withdrawn.message });
}

// Text as Markdown shows it, word for word: a notification's body is Markdown, and an agent's words for a command may
// hold its marks.
function markdownText(text: string): string {
  return text
    .replace(/[\\`*_[\]<>~|]/g, (mark) => `\\${mark}`)
    .replace(/^(\s*)([#+-])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2');
}

function unfollow(chatId: string, sessionId: string | null): void {
  if (sessionId === null) return;
  followed.get(`${chatId} ${sessionId}`)?.unsubscribe();
  followed.delete(`${chatId} ${sessionId}`);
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
    unsent: null,
    ...(rules && !waits && turns.failedTurn !== turnId ? { spokenRules: { agentSessionId: conversationOf(session, current), contextUsed: 0 } } : {}),
    ...(losesRules(prompt) ? { spokenRules: null } : {}),
  }));
  return { sessionId: session.id, turnId, queued };
}

// A start nothing here drives was lost as its Host stopped, and one that has run for ten minutes is taken as lost: either
// may be made again.
function stillStarting(chat: ChatRecord): boolean {
  return Boolean(chat.starting) && driving.has(startKey(chat.id, chat.starting?.since ?? 0)) && Date.now() - (chat.starting?.since ?? 0) < 600_000;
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
  const permissionMode = readPermissionMode(input.permissionMode);
  if (permissionMode === null) return bad(context, 'permissionMode', 'error.permission_mode');
  const runtimeOptions = readRuntimeOptions(input.runtimeOptions);
  if (runtimeOptions === null) return bad(context, 'runtimeOptions', 'error.runtime_options_shape');
  const projectId = optionalString(input, 'projectId');
  if (projectId === null) return bad(context, 'projectId', 'error.id_text');
  const workspaceId = optionalString(input, 'workspaceId');
  if (workspaceId === null) return bad(context, 'workspaceId', 'error.id_text');
  if (projectId !== undefined && workspaceId !== undefined) return bad(context, 'projectId', 'error.project_and_workspace');
  const workName = optionalString(input, 'workName');
  if (workName === null) return bad(context, 'workName', 'error.work_name_text');
  if (workName !== undefined && projectId === undefined) return bad(context, 'workName', 'error.work_name_without_project');
  const branch = optionalString(input, 'branch');
  if (branch === null) return bad(context, 'branch', 'error.branch_text');
  if (branch !== undefined && (projectId === undefined || workName !== undefined)) return bad(context, 'branch', 'error.branch_alone');
  const prompt = input.prompt === undefined || input.prompt === '' ? undefined : readPrompt(input.prompt);
  if (prompt === null) return bad(context, 'prompt', 'error.prompt_shape');
  const attachments = readAttachments(input.attachments);
  if (attachments === null) return bad(context, 'attachments', 'error.attachments_shape');
  if (attachments !== undefined && prompt !== undefined && typeof prompt !== 'string') return bad(context, 'attachments', 'error.attachments_with_parts');
  // A view that opened the new chat's tab before it started names the id, so the tab is the chat's own.
  const chatId = optionalString(input, 'chatId');
  if (chatId === null || (chatId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(chatId))) return bad(context, 'chatId', 'error.chat_id_shape');

  const runtime = await context.runtimes.get(runtimeId);
  if (!runtime.ok) return runtime.unavailable ? runtime : failure(t(context, 'error.no_such_runtime', { runtimeId }), false, 'runtimeId');
  if (permissionMode !== undefined && !runtime.value.permissionModes.includes(permissionMode)) {
    return failure(t(context, 'error.permission_mode_not_offered', { runtime: runtime.value.title, mode: t(context, `permission.${permissionMode}`) }), false, 'permissionMode');
  }

  const project = await projectOf(context, workerId, projectId, workspaceId, workName, branch);
  if (project !== null && 'ok' in project) return project;

  const since = Date.now();
  const chat: ChatRecord = {
    id: chatId ?? newId(),
    title: title ?? titleFrom(prompt, t(context, 'chat.untitled', { runtime: runtime.value.title })),
    runtimeId,
    workerId,
    project,
    model: model ?? null,
    agentDefinitionId: agentDefinitionId ?? null,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(runtimeOptions !== undefined ? { runtimeOptions } : {}),
    sessionId: null,
    agentSessionId: null,
    createdAt: since,
    lastPromptAt: null,
    releasedAt: null,
    starting: { since, prompt: prompt ?? null },
    startFailure: null,
    unsent: null,
  };
  driving.add(startKey(chat.id, since));
  const saved = await save(context, chat, null);
  if (!saved.ok) driving.delete(startKey(chat.id, since));
  if (!saved.ok) return chatId !== undefined && !saved.unavailable && saved.retriable ? bad(context, 'chatId', 'error.chat_exists') : saved;
  const started = firstStart(context, chat, since, prompt, attachments ?? []).finally(() => driving.delete(startKey(chat.id, since)));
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
  if (outcome.unsent !== null) return leaveUnsent(context, chat, runtime.value.title, outcome.sessionId, outcome.unsent);
  return { chatId: chat.id, sessionId: outcome.sessionId, turn: outcome.turn };
}

// A caller that waited hears which files its chat's agent does not take, and nothing is left behind for it: the chat's
// session is ended and the chat forgotten.
async function leaveUnsent(context: MethodCallContext, chat: ChatRecord, runtime: string, sessionId: string, unsent: UnsentPrompt): Promise<Failure> {
  unfollow(chat.id, sessionId);
  const ended = await context.sessions.end(sessionId);
  if (!ended.ok) void context.logger.warn('A chat whose agent does not take its files kept its session', { chatId: chat.id, sessionId, reason: ended.message });
  await context.store.delete(chatKey(chat.id));
  const kinds = unsent.kinds.map((kind) => t(context, `composer.kind_${kind}`)).join(', ');
  return failure(t(context, 'error.files_refused', { runtime, kinds, names: unsent.refused.join(', ') }), false, 'attachments');
}

// The project a new chat works in, as the caller named it: a new worktree of a project, or a workspace of one to share,
// on the chat's worker; null for neither, the chat then working in a folder of its own.
async function projectOf(
  context: MethodCallContext,
  workerId: string,
  projectId: string | undefined,
  workspaceId: string | undefined,
  workName: string | undefined,
  onBranch: string | undefined,
): Promise<ChatProject | Failure | Unavailable | null> {
  if (projectId !== undefined) {
    const found = await context.projects.get(projectId);
    if (!found.ok) return found.unavailable || found.retriable ? found : failure(t(context, 'error.no_such_project'), false, 'projectId');
    if (found.value.workerId !== workerId) return failure(t(context, 'error.project_elsewhere'), false, 'projectId');
    return { projectId: found.value.id, title: found.value.name, workspaceId: null, branch: null, workName: workName ?? null, ...(onBranch === undefined ? {} : { onBranch }) };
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
  since: number,
  words: ChatPrompt | undefined,
  attachments: readonly Attachment[],
): Promise<Answer<{ sessionId: string; turn: { turnId: string; queued: boolean } | null; unsent: UnsentPrompt | null }>> {
  const started = await startSession(context, chat, since);
  if ('ok' in started) return startFailed(context, chat.id, since, started);
  const { session } = started;
  if (words === undefined && attachments.length === 0) {
    const ended = await update(context, chat.id, (current) => ({ ...current, starting: null }));
    if (!ended.ok) return startFailed(context, chat.id, since, ended);
    return { sessionId: session.id, turn: null, unsent: null };
  }
  const text = words === undefined || typeof words === 'string' ? words ?? '' : null;
  const built = text === null ? { ok: true as const, prompt: words as ChatPrompt } : buildPrompt(text, attachments, session.promptCapabilities());
  if (!built.ok) {
    const unsent: UnsentPrompt = { prompt: text ?? '', refused: built.refused, kinds: built.kinds };
    const kept = await update(context, chat.id, (current) => ({ ...current, starting: null, unsent }));
    if (!kept.ok) return startFailed(context, chat.id, since, kept);
    return { sessionId: session.id, turn: null, unsent };
  }
  const sent = await send(context, started.chat, session, built.prompt, false);
  if ('ok' in sent) return startFailed(context, chat.id, since, sent);
  return { sessionId: session.id, turn: { turnId: sent.turnId as string, queued: sent.queued }, unsent: null };
}

async function startFailed<F extends Failure | Unavailable>(context: MethodCallContext, chatId: string, since: number, failed: F): Promise<F> {
  const kept = await update(context, chatId, (current) => (current.starting?.since === since ? { ...current, starting: null, startFailure: failed.message } : current));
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

// Starts an ended chat again on a fresh session that continues its conversation, then sends the prompt, if any;
// the record says it is starting meanwhile, and keeps why when it does not.
async function restart(context: MethodCallContext, chatId: string, prompt: ChatPrompt | null, spoken: boolean): Promise<Answer<PromptChatOutput>> {
  const since = Date.now();
  driving.add(startKey(chatId, since));
  return restartAt(context, chatId, since, prompt, spoken).finally(() => driving.delete(startKey(chatId, since)));
}

async function restartAt(context: MethodCallContext, chatId: string, since: number, prompt: ChatPrompt | null, spoken: boolean): Promise<Answer<PromptChatOutput>> {
  const marked = await update(context, chatId, (current) => ({ ...current, starting: { since, prompt }, startFailure: null }));
  if (!marked.ok) return marked;
  const live = await sessionOf(context, marked.value);
  const started = live && live.ok ? { chat: marked.value, session: live.value } : await startSession(context, marked.value, since);
  if ('ok' in started) return startFailed(context, chatId, since, started);
  followTurns(context, chatId, started.session);
  if (prompt === null) {
    const done = await update(context, chatId, (current) => ({ ...current, starting: null }));
    if (!done.ok) return done;
    return { sessionId: started.session.id, turnId: null, queued: false };
  }
  const sent = await send(context, started.chat, started.session, prompt, spoken);
  if ('ok' in sent) return startFailed(context, chatId, since, sent);
  return sent;
}

// Ends a start whose Host stopped under it, which would otherwise say it is starting for ever; one this process drives is
// left to run. A chat whose session is there, and was sent the prompt if there was one, runs. Any other did not start:
// its words go back to be sent again, as nothing says whether an agent had them.
export async function settleStart(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ starting: boolean }>> {
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const { chat } = loaded;
  const start = chat.starting ?? null;
  if (start === null) return { starting: false };
  if (driving.has(startKey(chat.id, start.since))) return { starting: true };
  const live = await sessionOf(context, chat);
  if (live && !live.ok) return live;
  const session = live?.value ?? null;
  const runs = session !== null && (start.prompt === null || session.lastPromptAt() !== null || session.currentTurn() !== null);
  const words = start.prompt === null ? '' : promptText(start.prompt).trim();
  const settled = await update(context, chat.id, (current) => {
    if (current.starting?.since !== start.since) return current;
    if (runs) return { ...current, starting: null };
    return { ...current, starting: null, startFailure: t(context, 'error.start_lost'), ...(words === '' ? {} : { unsent: { prompt: words, refused: [], kinds: [] } }) };
  });
  if (!settled.ok) return settled;
  if (session !== null) followTurns(context, chat.id, session);
  return { starting: Boolean(settled.value.starting) };
}

export async function resumeChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ sessionId: string | null }>> {
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const live = await sessionOf(context, loaded.chat);
  if (live && !live.ok) return live;
  if (live && live.ok) {
    // A chat opened again, as after the Host restarted, is followed again, so a request its agent holds is heard of.
    followTurns(context, loaded.chat.id, live.value);
    return { sessionId: live.value.id };
  }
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

export async function endChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ ended: boolean }>> {
  const loaded = await loadChat(context, input.chatId);
  if ('ok' in loaded) return loaded;
  const chat = loaded.chat;
  let agentSessionId = chat.agentSessionId;
  // The mode its session ran in, changed from Chat or elsewhere, is the one the chat resumes in.
  let permissionMode = chat.permissionMode;
  unfollow(chat.id, chat.sessionId);
  if (chat.sessionId !== null) {
    const live = await sessionOf(context, chat);
    if (live && live.ok) {
      agentSessionId = agentSessionOf(live.value, agentSessionId);
      if (live.value.permissionMode() !== (chat.permissionMode ?? 'allow')) permissionMode = live.value.permissionMode();
    }
    if (live && !live.ok) return live;
    if (live && live.ok) {
      const ended = await context.sessions.end(chat.sessionId);
      if (!ended.ok) {
        // The chat stays on its session, so it is followed again, and a request its agent still holds is heard of.
        followTurns(context, chat.id, live.value);
        return ended;
      }
    }
  }
  const updated = await update(context, chat.id, (current) => ({
    ...current,
    sessionId: null,
    agentSessionId,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    releasedAt: current.releasedAt ?? Date.now(),
    starting: null,
  }));
  if (!updated.ok) return updated;
  return { ended: chat.sessionId !== null };
}

// The older name of end-chat, which callers written before it still call, answered in its older word.
export async function releaseChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ released: boolean }>> {
  const answer = await endChat(context, input);
  return 'ok' in answer ? answer : { released: answer.ended };
}

export async function removeChat(context: MethodCallContext, input: Record<string, unknown>): Promise<Answer<{ removed: boolean }>> {
  const ended = await endChat(context, input);
  if ('ok' in ended) return ended;
  const removed = await context.store.delete(chatKey(input.chatId as string));
  if (!removed.ok) return removed;
  return { removed: true };
}

export async function listChats(context: MethodCallContext): Promise<Answer<{ chats: ListedChat[] }>> {
  const keys = await context.store.list('chats/');
  if (!keys.ok) return keys;
  const chats: ChatRecord[] = [];
  for (const key of keys.value) {
    const chat = await context.store.getJson<ChatRecord>(key);
    if (!chat.ok) return chat;
    if (chat.value) chats.push(chat.value);
  }
  chats.sort((a, b) => (b.lastPromptAt ?? b.createdAt) - (a.lastPromptAt ?? a.createdAt));
  return { chats: chats.map((chat) => ({ ...chat, endedAt: chat.releasedAt })) };
}

import type { ActionContext, Failure, OpenRequest, OptionSourceContext, SelectChoice, Session, Subscription, Unavailable } from '../../application';
import { openInChat, requestFor, requestForNew } from './link.ts';
import { type ChatRecord, type CreateChatOutput, applicationId, chatKey, projectLabel } from './shared.ts';
import { failure, text } from './text.ts';

// Where nothing can open, such as a Deck with no Target, the answer says why.
async function open(context: ActionContext, request: OpenRequest): Promise<void | Failure | Unavailable> {
  const opened = await openInChat(context, request);
  if (!opened.ok) return opened;
}

// A chat's tab is named by the chat and names its session; one whose record cannot be read keeps the name its tab has.
async function requestForChat(context: ActionContext, chatId: string): Promise<OpenRequest> {
  const chat = await context.store.getJson<ChatRecord>(chatKey(chatId));
  const record = chat.ok ? chat.value : null;
  return requestFor(chatId, record?.title ?? '', record?.sessionId ?? null);
}

function required(context: ActionContext, input: Record<string, unknown>, key: string): string | Failure {
  const value = input[key];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return failure(text(context, `action.${key}_required`), false, key);
}

export async function newChat(context: ActionContext): Promise<void | Failure | Unavailable> {
  return open(context, await requestForNew(context, text(context, 'new.heading')));
}

export async function startChat(context: ActionContext, input: Record<string, unknown>): Promise<void | Failure | Unavailable> {
  const runtimeId = required(context, input, 'runtime');
  if (typeof runtimeId !== 'string') return runtimeId;
  const workerId = required(context, input, 'worker');
  if (typeof workerId !== 'string') return workerId;
  const prompt = required(context, input, 'prompt');
  if (typeof prompt !== 'string') return prompt;
  const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : undefined;
  const created = await context.methods.call<CreateChatOutput>(applicationId, 'create-chat', { runtimeId, workerId, prompt, ...(title ? { title } : {}) });
  if (!created.ok) return created;
  // The chat runs whether or not a Deck has somewhere to open it, so only a fault is answered.
  const opened = await open(context, await requestForChat(context, created.value.chatId));
  if (opened && !('unavailable' in opened)) return opened;
}

export async function openChat(context: ActionContext, input: Record<string, unknown>): Promise<void | Failure | Unavailable> {
  const chatId = required(context, input, 'chat');
  if (typeof chatId !== 'string') return chatId;
  return open(context, await requestForChat(context, chatId));
}

export async function promptChat(context: ActionContext, input: Record<string, unknown>): Promise<void | Failure | Unavailable> {
  const chatId = required(context, input, 'chat');
  if (typeof chatId !== 'string') return chatId;
  const prompt = required(context, input, 'prompt');
  if (typeof prompt !== 'string') return prompt;
  const sent = await context.methods.call(applicationId, 'prompt-chat', { chatId, prompt });
  if (!sent.ok) return sent;
}

export async function endChat(context: ActionContext, input: Record<string, unknown>): Promise<void | Failure | Unavailable> {
  const chatId = required(context, input, 'chat');
  if (typeof chatId !== 'string') return chatId;
  const ended = await context.methods.call(applicationId, 'end-chat', { chatId });
  if (!ended.ok) return ended;
}

// How long a session has to hand over the requests its agent holds, for the one that waited longest to be told.
const HANDOVER_MILLISECONDS = 2000;

// Opens the chat whose agent has waited longest for the person's approval, as the approvals badge does when pressed.
// Each session that holds a request hands over its oldest first; one that hands over nothing in time counts after the
// rest, the least recently prompted first.
export async function openApproval(context: ActionContext): Promise<void | Failure | Unavailable> {
  const chats = await recordedChats(context);
  if (!Array.isArray(chats)) return chats;
  const waiting: { chat: ChatRecord; session: Session }[] = [];
  for (const chat of chats) {
    if (chat.sessionId === null) continue;
    const session = await context.sessions.get(chat.sessionId);
    if (session.ok && session.value.pendingPermissions() > 0) waiting.push({ chat, session: session.value });
  }
  if (waiting.length === 0) return failure(text(context, 'action.no_approval'), false);
  const asked = await Promise.all(waiting.map(({ session }) => oldestAsked(session)));
  const [longest] = waiting
    .map((entry, index) => ({ ...entry, askedAt: asked[index] ?? Infinity }))
    .sort((one, other) => one.askedAt - other.askedAt || (one.chat.lastPromptAt ?? one.chat.createdAt) - (other.chat.lastPromptAt ?? other.chat.createdAt));
  return open(context, requestFor(longest!.chat.id, longest!.chat.title, longest!.session.id));
}

// When the oldest request a session holds was asked; Infinity where it hands over none in time.
function oldestAsked(session: Session): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    let subscription: Subscription | null = null;
    const finish = (askedAt: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription?.unsubscribe();
      resolve(askedAt);
    };
    const timer = setTimeout(() => finish(Infinity), HANDOVER_MILLISECONDS);
    subscription = session.watchPermissions((event) => {
      if (event.type === 'permission.asked') finish(event.request.askedAt);
    });
    if (settled) subscription.unsubscribe();
  });
}

// Every chat Chat has recorded.
async function recordedChats(context: OptionSourceContext | ActionContext): Promise<ChatRecord[] | Failure | Unavailable> {
  const keys = await context.store.list('chats/');
  if (!keys.ok) return keys;
  const chats: ChatRecord[] = [];
  for (const key of keys.value) {
    const chat = await context.store.getJson<ChatRecord>(key);
    if (!chat.ok) return chat;
    if (chat.value) chats.push(chat.value);
  }
  return chats;
}

export async function listChatChoices(context: OptionSourceContext): Promise<readonly SelectChoice[] | Failure | Unavailable> {
  const chats = await recordedChats(context);
  if (!Array.isArray(chats)) return chats;
  return chats
    .sort((a, b) => (b.lastPromptAt ?? b.createdAt) - (a.lastPromptAt ?? a.createdAt))
    .map((chat) => ({ value: chat.id, label: chat.title, description: chat.releasedAt ? text(context, 'state.ended') : projectLabel(chat.project) ?? text(context, 'conversation.no_project') }));
}

// The sessions a Chat panel can be set to open on: every public one, newest first, named by the chat that runs
// it, or else by its runtime.
export async function listSessionChoices(context: OptionSourceContext): Promise<readonly SelectChoice[] | Failure | Unavailable> {
  const sessions = await context.sessions.list();
  if (!sessions.ok) return sessions;
  const keys = await context.store.list('chats/');
  if (!keys.ok) return keys;
  const titles = new Map<string, string>();
  for (const key of keys.value) {
    const chat = await context.store.getJson<ChatRecord>(key);
    if (!chat.ok) return chat;
    if (chat.value?.sessionId) titles.set(chat.value.sessionId, chat.value.title);
  }
  const runtimes = await context.runtimes.list();
  const runtimeTitle = (id: string): string => (runtimes.ok ? runtimes.value.find((runtime) => runtime.id === id)?.title : undefined) ?? id;
  return sessions.value
    .filter((session) => session.visibility === 'public')
    .sort((a, b) => (b.lastPromptAt() ?? b.createdAt) - (a.lastPromptAt() ?? a.createdAt))
    .map((session) => ({
      value: session.id,
      label: titles.get(session.id) ?? session.name?.() ?? text(context, 'list.session_title', { runtime: runtimeTitle(session.runtimeId) }),
      description: text(context, session.isActive() ? 'state.session_active' : 'state.session_inactive'),
    }));
}

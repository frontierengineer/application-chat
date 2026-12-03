import type { DeckPanel, OpenRequest, OpenedPanel, PanelContext, PanelValues, Result, Subscription, SurfaceContext } from '../../application';
import { newId } from './shared.ts';

// What a Chat panel shows and is opened on: a chat by its id, or another session as `session:` and its id.
export type Target = string;

// The panels that show one chat: Chat, and Compact chat where a Surface cannot show Chat.
export type ChatPanelId = 'chat' | 'chat-compact';

const MOST_TITLE = 120;

function clipped(title: string): string {
  return title.length > MOST_TITLE ? `${title.slice(0, MOST_TITLE - 1).trimEnd()}…` : title;
}

// A Chat panel's values as they name what it shows: a chat with the session it runs on, if any, so the Sessions
// view's Open finds its tab; a session no chat runs; or neither. `new` marks a chat not started yet, whose id is
// already chosen.
export function fieldsOf(target: Target | null, chatSessionId: string | null = null): PanelValues {
  if (target === null) return { chat: '', sessionId: '', new: false };
  if (target.startsWith('session:')) return { chat: '', sessionId: target.slice('session:'.length), new: false };
  return { chat: target, sessionId: chatSessionId ?? '', new: false };
}

// A new chat's form, as a Chat panel's values: the id the chat takes once it starts.
export function fieldsOfNew(chatId: string): PanelValues {
  return { chat: chatId, sessionId: '', new: true };
}

// What a Chat panel in the Deck shows, read from its values; null for a new chat's form and for none.
export function targetOfFields(values: PanelValues): Target | null {
  if (values.new === true) return null;
  if (typeof values.chat === 'string' && values.chat !== '') return values.chat;
  if (typeof values.sessionId === 'string' && values.sessionId !== '') return `session:${values.sessionId}`;
  return null;
}

// Opening a chat or a session: keyed by what it is, so a Target never holds it twice, and titled with its name.
export function requestFor(target: Target, title: string, chatSessionId: string | null = null): OpenRequest {
  return { key: target, values: fieldsOf(target, chatSessionId), title: clipped(title) };
}

// Opening a new chat's form. Its key is the id the chat takes once it starts, so the tab that asked the first
// prompt is the tab of the chat it started. A form already open in a Target and not yet sent is opened again
// rather than a second one beside it.
export async function requestForNew(context: SurfaceContext, title: string): Promise<OpenRequest> {
  const held = await context.panels.inDeck();
  const waiting = held.ok ? held.value.find((panel) => panel.targetId !== '' && panel.key !== '' && panel.values.new === true && panel.values.chat === panel.key) : undefined;
  const chatId = waiting?.key ?? newId();
  return { key: chatId, values: fieldsOfNew(chatId), title: clipped(title) };
}

// From the Chats panel, an action or a Chat panel: opens it in a Target of the Deck, where a multi Target brings
// forward the tab already on that key or adds one, and a single Target shows it in place of what it showed. It
// opens in the Chat panel, or in the compact one where the Surface cannot show Chat.
export async function openInChat(context: SurfaceContext, request: OpenRequest, panelId: ChatPanelId = 'chat'): Promise<Result<OpenedPanel>> {
  const opened = await context.panels.open(panelId, request);
  if (opened.ok || !opened.unavailable || panelId === 'chat-compact') return opened;
  return context.panels.open('chat-compact', request);
}

// In a Chat panel: whether its instance is in a Target, where showing another chat is opening it.
export async function inTarget(context: PanelContext): Promise<boolean> {
  const held = await context.panels.inDeck();
  return held.ok && held.value.some((panel) => panel.instanceId === context.instance.instanceId && panel.targetId !== '');
}

// In the Chats panel: what the Chat panels of this Deck show, one in front of its stack in a Target first.
export function onChatShown(context: PanelContext, handler: (target: Target | null) => void): Subscription {
  const pick = (panels: readonly DeckPanel[]): Target | null => {
    const chats = panels.filter((panel) => panel.panelId === 'chat' || panel.panelId === 'chat-compact');
    const shown = chats.find((panel) => panel.front && panel.targetId !== '') ?? chats.find((panel) => panel.front) ?? chats[0];
    return shown === undefined ? null : targetOfFields(shown.values);
  };
  void context.panels.inDeck().then((panels) => {
    if (panels.ok) handler(pick(panels.value));
  });
  return context.panels.onChange((panels) => handler(pick(panels)));
}

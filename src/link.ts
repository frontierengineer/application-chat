import type { DeckPanel, OpenRequest, OpenedPanel, PanelContext, PanelValues, Result, Session, Subscription, SurfaceContext } from '../../application';
import { newId } from './shared.ts';

// What a Chat panel shows and is opened on: a chat by its id, or another session as `session:` and its id.
export type Target = string;

// The panels that show one chat: Chat, and Compact chat where a Surface cannot show Chat.
export type ChatPanelId = 'chat' | 'chat-compact';

const MOST_TITLE = 120;
const MOST_KEY = 200;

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

// What a File panel shows: a file of the directory a session works in, by its path relative to that directory, or by
// the path the agent named where that is outside it; and the line to show, or none.
export interface FileShown { sessionId: string; path: string; line: number | null }

export function fileOfFields(values: PanelValues): FileShown | null {
  const { sessionId, path, line } = values;
  if (typeof sessionId !== 'string' || sessionId === '' || typeof path !== 'string' || path === '') return null;
  return { sessionId, path, line: typeof line === 'number' && Number.isInteger(line) && line >= 1 ? line : null };
}

// A path keeps its end, where its file's name is, when it is cut to fit.
function tail(text: string, most: number): string {
  return text.length > most ? `…${text.slice(text.length - most + 1)}` : text;
}

// A File panel's tab is named by its file's path.
export function fileTitle(path: string): string {
  return tail(path, MOST_TITLE);
}

// Opening a file: keyed by its session and its path, so a Target never holds it twice, and named by its path.
export function requestForFile(file: FileShown): OpenRequest {
  const key = `${file.sessionId}:${file.path}`;
  return { key: key.length > MOST_KEY ? `${file.sessionId}:${tail(file.path, MOST_KEY - file.sessionId.length - 1)}` : key, values: { ...file }, title: fileTitle(file.path) };
}

// A path as an agent wrote it, placed in the directory its session works in.
export interface Placed {
  // Relative to the directory where the file is inside it, `/` between its parts, and `.` for the directory itself;
  // whole, as its worker spells it, where it is outside.
  path: string;
  line: number | null;
  inside: boolean;
}

// `:12`, `:12:5`, `:12-20`, `#L12` and `#L12-L20`, as agents write a line after a path.
const LINE = /(?<=[^\\/])(?::(\d+)(?:[:-]\d+)*|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/;
const DRIVE = /^[A-Za-z]:(?=[\\/])/;
// A drive's path as a file: address gives it, `/C:/…`.
const ADDRESSED_DRIVE = /^\/(?=[A-Za-z]:[\\/])/;
const SHARE = /^\\\\(?=[^\\/])/;

const onWindows = (path: string): boolean => DRIVE.test(path) || SHARE.test(path);

// The parts of a path, `..` taking the one before it.
function partsOf(path: string, separators: RegExp, from: readonly string[] = []): string[] {
  const parts = [...from];
  for (const part of path.split(separators)) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts;
}

// A file an agent named, absolute or relative, with its line beside it or at its end, on a worker of any system. A
// worker that runs Windows takes either slash and tells no case apart. The directory is empty until Frontier knows it,
// and the path is then Frontier's to place.
export function placeOf(directory: string, named: string, line: number | null): Placed {
  const written = LINE.exec(named);
  const whole = (written === null ? named : named.slice(0, written.index)).replace(ADDRESSED_DRIVE, '');
  const at = line ?? Number(written?.[1] ?? written?.[2] ?? 0);
  const shown = Number.isInteger(at) && at >= 1 ? at : null;
  if (directory === '') return { path: whole, line: shown, inside: true };
  const windows = onWindows(directory);
  const separators = windows ? /[\\/]+/ : /\/+/;
  const absolute = whole.startsWith('/') || onWindows(whole);
  const root = partsOf(directory, separators);
  const parts = partsOf(whole, separators, absolute ? [] : root);
  const same = (one: string, other: string | undefined): boolean => one === other || (windows && one.toLowerCase() === other?.toLowerCase());
  if (root.every((part, index) => same(part, parts[index]))) return { path: parts.slice(root.length).join('/') || '.', line: shown, inside: true };
  if (absolute) return { path: whole, line: shown, inside: false };
  return { path: windows ? `${SHARE.test(directory) ? '\\\\' : ''}${parts.join('\\')}` : `/${parts.join('/')}`, line: shown, inside: false };
}

// Whether the worker refuses a session every file, its directory among them, rather than the one asked for: as it does
// for a session released, or for one whose directory is gone.
export async function refusedItsFiles(session: Session): Promise<boolean> {
  const directory = await session.files.list({ path: '' });
  return !directory.ok && !directory.unavailable && !directory.retriable;
}

// From a Chat panel: opens a file the agent named, in a target of the deck, beside the chat. It opens in the person's
// File Editor for it, and in Chat's own File panel where none opens it, where this Frontier has no File Editors, and
// where it lies outside the directory the session works in, which the File panel says.
//
// No panel of Chat's lists 'frontier:file', or the File panel, in its `opens`: a panel that lists any is never itself in
// a target, which is where every chat is. What a panel in a target opens lands beside it all the same.
export async function openFile(context: SurfaceContext, session: Session, { path, line, inside }: Placed): Promise<Result<unknown>> {
  if (inside) {
    const opened = await context.fileEditors?.open({ sessionId: session.id, path, ...(line === null ? {} : { line }) });
    if (opened !== undefined && (opened.ok || !opened.unavailable)) return opened;
  }
  return context.panels.open('file', requestForFile({ sessionId: session.id, path, line }));
}

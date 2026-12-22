import type { FieldValues, PermissionMode, PromptContentPart, RuntimeModelSelection, SessionUsage } from '../../application';

export const applicationId = 'github.com/frontierengineer/application-chat';

// The project a chat works in, and its workspace there: the worktree made for the chat's first session, on a branch
// named from the work name or on one that exists, or a workspace of the project the chat shares, its own checkout or another session's
// worktree. Every session the chat starts afterwards works in that same workspace.
export interface ChatProject {
  projectId: string;
  // The project's name as the chat was started.
  title: string;
  // null until the chat's first session is made in a new worktree of the project.
  workspaceId: string | null;
  // The worktree's branch, as Frontier named it; null in the project's own checkout, and until it is known.
  branch: string | null;
  // What the person named the chat's work, which its new worktree's branch is named from; null where Frontier names
  // it, or the chat shares a workspace.
  workName: string | null;
  // The branch that exists the chat's new worktree is to be on; absent where its branch is a new one.
  onBranch?: string;
}

export interface ChatRecord {
  id: string;
  title: string;
  runtimeId: string;
  workerId: string;
  // null for a chat that works in a folder of its own. Absent from a record kept before Frontier had projects, whose
  // sessions resume where their conversation began.
  project?: ChatProject | null;
  model: RuntimeModelSelection | null;
  agentDefinitionId: string | null;
  // How far the chat's agent acts without asking the person: every session of the chat starts in it, and a change of
  // its session's is kept here. Absent for a chat started naming none, whose sessions start in Frontier's default.
  permissionMode?: PermissionMode;
  // The runtime's own options the chat was started with, which every session of it starts with. Absent for a chat
  // started naming none.
  runtimeOptions?: FieldValues;
  sessionId: string | null;
  agentSessionId: string | null;
  createdAt: number;
  lastPromptAt: number | null;
  // When the chat was ended, null while it runs. Kept, and listed, under its older name; list-chats says endedAt beside it.
  releasedAt: number | null;
  // While the agent starts in the background; null once it runs or failed. A start whose Host stopped under it leaves it
  // here, for settle-start to end.
  starting?: ChatStart | null;
  // Why the agent last failed to start, in the runtime's or Frontier's words; null when it started.
  startFailure?: string | null;
  // The first prompt, not sent because its agent does not take files attached to it, its words and the names and kinds
  // of the files refused, never the files; or the words of a prompt whose start was lost, with no file refused. null or
  // absent once a prompt is sent, or when each was.
  unsent?: UnsentPrompt | null;
  // Where the agent was sent the rules for real time: its own id for the conversation, and the most context it has
  // reported since, as a fall well below that is a compaction, which may have lost them. null or absent when the next
  // spoken turn is to carry them.
  spokenRules?: { agentSessionId: string; contextUsed: number } | null;
  // The context and cost the agent last truly reported, and the conversation they are of, so a view shows them at once.
  // Read it through keptUsage. null or absent when nothing is known of the conversation the chat is in.
  usage?: ChatUsage | null;
}

// A chat as list-chats answers it.
export interface ListedChat extends ChatRecord {
  endedAt: number | null;
}

// since is when it began, the prompt what the agent is to be sent, and step the last step Frontier said it took, worded
// for the person; late once the agent has not connected within thirty seconds.
export interface ChatStart {
  since: number;
  prompt: ChatPrompt | null;
  step?: string;
  late?: true;
}

// agentSessionId is the agent's own id for the conversation, or the session's while the agent has given none.
export interface ChatUsage extends SessionUsage {
  agentSessionId: string;
}

export type ChatPrompt = string | readonly PromptContentPart[];

// kinds are 'image', 'audio' or 'file', as the composer names what an agent does not take.
export interface UnsentPrompt {
  prompt: string;
  refused: string[];
  kinds: string[];
}

// A file attached to a prompt, as a view hands it over.
export interface ChatAttachment {
  name: string;
  type: string;
  data: Uint8Array;
}

export interface CreateChatInput {
  // The id the chat takes, chosen by a view that opened its tab first; one is made when absent.
  chatId?: string;
  runtimeId: string;
  workerId: string;
  title?: string;
  model?: RuntimeModelSelection;
  agentDefinitionId?: string;
  // One of the runtime's permissionModes; Frontier's default where absent.
  permissionMode?: PermissionMode;
  // The runtime's own options, keyed by its option keys; each one's default where absent.
  runtimeOptions?: FieldValues;
  // A new worktree of this project, its branch named from workName, or Frontier's own name without one.
  projectId?: string;
  workName?: string;
  // Or the new worktree is on this branch, which exists: a local one, or one a remote had when it was last fetched.
  branch?: string;
  // Or this workspace of a project, shared: the project's own checkout or another session's worktree.
  workspaceId?: string;
  prompt?: ChatPrompt;
  // Files sent with the first prompt, as the composer sends a prompt's, once the agent is open; the prompt is then words.
  attachments?: ChatAttachment[];
  // false answers once the chat is recorded and starts its agent in the background.
  wait?: boolean;
}

export type CreateChatOutput = {
  chatId: string;
  // null when the agent is still starting (wait: false).
  sessionId: string | null;
  turn: { turnId: string; queued: boolean } | null;
};

export interface PromptChatInput {
  chatId: string;
  prompt: ChatPrompt;
  // true when the person said it in real time, so the agent is told its reply is read aloud.
  spoken?: boolean;
}

export type PromptChatOutput = {
  // null, with turnId, when the chat's agent is starting again in the background (wait: false).
  sessionId: string | null;
  turnId: string | null;
  queued: boolean;
};

// The usage known once the agent reports again. It may report a context of zero for a turn that was cancelled, that
// failed or whose provider counted no tokens, and no cost while a turn runs, so each figure is kept until a newer real
// one takes its place, higher or lower. A context of zero, in what is known, is one not known yet.
export function latestUsage(known: SessionUsage | null, reported: SessionUsage): SessionUsage {
  const cost = reported.costAmount !== null ? reported : known;
  return {
    contextUsed: reported.contextUsed > 0 ? reported.contextUsed : (known?.contextUsed ?? 0),
    contextWindow: reported.contextWindow > 0 ? reported.contextWindow : (known?.contextWindow ?? 0),
    costAmount: cost?.costAmount ?? null,
    costCurrency: cost?.costCurrency ?? null,
  };
}

// The usage a chat's record keeps of the conversation the chat is in, not of one its agent has left.
export function keptUsage(chat: ChatRecord): ChatUsage | null {
  const usage = chat.usage ?? null;
  return usage !== null && (usage.agentSessionId === chat.agentSessionId || usage.agentSessionId === chat.sessionId) ? usage : null;
}

// Whether a prompt is an agent's command to start its conversation afresh, which it may do under the same id.
export function startsAfresh(prompt: ChatPrompt): boolean {
  return /^\/(clear|new|reset)(\s|$)/.test(promptText(prompt).trim());
}

export function chatKey(chatId: string): string {
  return `chats/${chatId}`;
}

// The permission mode the last chat a person started from the new chat's form started in, which the next one starts on.
export const permissionModeKey = 'settings/permission-mode';

// Every permission mode, in the order a person reads them: from asking the most to asking nothing.
export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'auto', 'allow'];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.includes(value as PermissionMode);
}

// The modes a runtime offers, in that order.
export function offeredModes(offered: readonly PermissionMode[] | undefined): PermissionMode[] {
  return PERMISSION_MODES.filter((mode) => offered?.includes(mode));
}


export function promptText(prompt: ChatPrompt): string {
  if (typeof prompt === 'string') return prompt;
  return prompt.map((part) => (part.type === 'text' ? part.text : '')).join('\n').trim();
}

export function titleFrom(prompt: ChatPrompt | undefined, fallback: string): string {
  const line = prompt === undefined ? '' : promptText(prompt).split('\n').map((text) => text.trim()).find((text) => text.length > 0) ?? '';
  if (line === '') return fallback;
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

// A chat's title as its session is named: Frontier keeps a session's name to 60 characters.
export function sessionName(title: string): string {
  const name = title.trim();
  return name.length > 60 ? `${name.slice(0, 59).trimEnd()}…` : name;
}

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Where a chat works, as a person reads it: its project, and the worktree's branch once it is known; null for a chat
// that works in a folder of its own.
export function projectLabel(project: ChatProject | null | undefined): string | null {
  if (!project) return null;
  return project.branch ? `${project.title} · ${project.branch}` : project.title;
}

import type { PromptContentPart, RuntimeModelSelection } from '../../application';

export const applicationId = 'github.com/frontierengineer/application-chat';

export interface ChatWorkspace {
  workspaceId: string;
  title: string;
}

export interface ChatRecord {
  id: string;
  title: string;
  runtimeId: string;
  workerId: string;
  workspace: ChatWorkspace | null;
  model: RuntimeModelSelection | null;
  agentDefinitionId: string | null;
  personaId: string | null;
  sessionId: string | null;
  agentSessionId: string | null;
  createdAt: number;
  lastPromptAt: number | null;
  releasedAt: number | null;
  // While the agent starts in the background, since when and the prompt it is to be sent; null once it runs or failed.
  starting?: { since: number; prompt: ChatPrompt | null } | null;
  // Why the agent last failed to start, in the runtime's or Frontier's words; null when it started.
  startFailure?: string | null;
  // Where the agent was sent the rules for real time: its own id for the conversation, and the most context it has
  // reported since, as a fall well below that is a compaction, which may have lost them. null or absent when the next
  // spoken turn is to carry them.
  spokenRules?: { agentSessionId: string; contextUsed: number } | null;
}

export type ChatPrompt = string | readonly PromptContentPart[];

export interface WorkspaceChoice {
  workspaceId: string;
}

// What a chat's work in its slot of a workspace goes by, so every session the chat starts, resumed or not,
// continues the same work there (a git workspace names its branch from it).
export function workNameOf(chatId: string): string {
  return `chat-${chatId}`;
}

export interface CreateChatInput {
  // The id the chat takes, chosen by a view that opened its tab first; one is made when absent.
  chatId?: string;
  runtimeId: string;
  workerId: string;
  title?: string;
  model?: RuntimeModelSelection;
  agentDefinitionId?: string;
  personaId?: string;
  workspace?: WorkspaceChoice;
  prompt?: ChatPrompt;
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

export function chatKey(chatId: string): string {
  return `chats/${chatId}`;
}

// Written while a view shows the chat to a person, so its finished turns need no notification.
export function seenKey(chatId: string): string {
  return `seen/${chatId}`;
}

// How long a view's mark that it shows a chat holds; a view writes it again well within this.
export const SEEN_MILLISECONDS = 30_000;

export function promptText(prompt: ChatPrompt): string {
  if (typeof prompt === 'string') return prompt;
  return prompt.map((part) => (part.type === 'text' ? part.text : '')).join('\n').trim();
}

export function titleFrom(prompt: ChatPrompt | undefined, fallback: string): string {
  const line = prompt === undefined ? '' : promptText(prompt).split('\n').map((text) => text.trim()).find((text) => text.length > 0) ?? '';
  if (line === '') return fallback;
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

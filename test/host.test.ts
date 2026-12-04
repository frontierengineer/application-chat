import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Failure, MethodCallContext } from '../../application';
import { registration } from '../host.ts';
import type { ChatRecord, CreateChatOutput, PromptChatOutput } from '../src/shared.ts';
import { FakeInstallation } from './fake-installation.ts';

const translations = (JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> }).en;

function setup() {
  const installation = new FakeInstallation();
  installation.host = registration;
  installation.workers.push({ id: 'w1', title: 'Laptop', connected: true }, { id: 'w2', title: 'Build server', connected: true });
  installation.addRuntime('claude', 'Claude Code', ['w1', 'w2']);
  installation.workspaces.push({ id: 'project', name: 'project', workerId: 'w1', slotCount: 1, holders: [] });
  const context = installation.context(translations) as unknown as MethodCallContext;
  const call = async <T>(method: string, input: Record<string, unknown>): Promise<T | Failure> =>
    (await (registration.methods[method as keyof typeof registration.methods] as { call: (context: MethodCallContext, input: Record<string, unknown>) => Promise<unknown> }).call(context, input)) as T | Failure;
  return { installation, call };
}

function value<T>(answer: T | Failure | { ok: false; unavailable: true; message: string }): T {
  assert.ok(!(answer && typeof answer === 'object' && 'ok' in answer), `expected a value, got ${JSON.stringify(answer)}`);
  return answer as T;
}

function failureOf(answer: unknown): Failure {
  assert.ok(answer && typeof answer === 'object' && 'ok' in answer && (answer as Failure).ok === false && !(answer as { unavailable?: boolean }).unavailable, `expected a failure, got ${JSON.stringify(answer)}`);
  return answer as Failure;
}

test('create-chat starts a public session, records the chat and sends the first prompt', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w2', prompt: 'Fix the flaky test in ci.yml\nand explain why', personaId: 'calm', agentDefinitionId: 'reviewer', model: { modelId: 'opus', settings: { effort: 'high' } } }));
  assert.equal(created.sessionId, 'session-1');
  assert.deepEqual(created.turn, { turnId: 'session-1-turn-1', queued: false });
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w2', agentDefinitionId: 'reviewer', personaId: 'calm', model: { modelId: 'opus', settings: { effort: 'high' } } });
  const chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.title, 'Fix the flaky test in ci.yml');
  assert.equal(chat.sessionId, 'session-1');
  assert.equal(chat.agentSessionId, 'agent-session-1');
  assert.equal(chat.workspace, null);
  assert.ok(chat.lastPromptAt);
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, ['Fix the flaky test in ci.yml\nand explain why']);
});

test('create-chat takes a slot of the chosen workspace under the chat\'s work name, and release frees it and keeps the conversation to resume on the same work', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', workspaceId: 'project', workName: `chat-${created.chatId}` });
  assert.equal(created.turn, null);
  assert.deepEqual(installation.workspaces[0]?.holders, [created.sessionId]);
  let chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.deepEqual(chat.workspace, { workspaceId: 'project', title: 'project' });
  assert.equal(chat.title, 'Chat with Claude Code');

  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: true });
  assert.deepEqual(installation.released, ['session-1']);
  assert.deepEqual(installation.workspaces[0]?.holders, [], 'releasing the session frees its slot');
  chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.sessionId, null);
  assert.ok(chat.releasedAt);
  assert.deepEqual(chat.workspace, { workspaceId: 'project', title: 'project' });
  assert.equal(chat.agentSessionId, 'agent-session-1');

  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'carry on' }));
  assert.equal(sent.sessionId, 'session-2');
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', workspaceId: 'project', workName: `chat-${created.chatId}`, agentSessionId: 'agent-session-1' });
  chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.sessionId, 'session-2');
  assert.equal(chat.releasedAt, null);
  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: true });
  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: false });
});

test('a chat whose workspace has no free slot is refused naming the chats and sessions holding it, and kept as nothing', async () => {
  const { installation, call } = setup();
  installation.workspaces[0]!.slotCount = 2;
  installation.workspaces[0]!.holders.push('session-elsewhere');
  value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' }, title: 'Login fix' }));
  const answer = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } }));
  assert.equal(answer.message, 'Every slot of this workspace is held, by session-elsewhere, the chat “Login fix” (session-1). Release one of them, then try again.');
  assert.equal(answer.retriable, true);
  assert.deepEqual(answer.detail, { kind: 'full', workspaceId: 'project', workerId: 'w1', slotCount: 2, sessionIds: ['session-elsewhere', 'session-1'] });
  assert.equal(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats.length, 1);
});

test('a chat whose work a session not released still has is refused naming that session', async () => {
  const { installation, call } = setup();
  installation.workspaces[0]!.slotCount = 2;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } }));
  const record = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  installation.store.seed(`chats/${created.chatId}`, { ...record, sessionId: null, releasedAt: 1 });
  const answer = failureOf(await call('prompt-chat', { chatId: created.chatId, prompt: 'again' }));
  assert.equal(answer.message, "This chat's work in the workspace is already in use by session-1. Release that session, then try again.");
  assert.equal(answer.field, 'workName');
  assert.deepEqual(answer.detail, { kind: 'workNameInUse', sessionId: 'session-1' });
  assert.deepEqual(installation.workspaces[0]?.holders, ['session-1']);
});

test('a session kept holding its slot after its agent did not open is named for the person to release', async () => {
  const { installation, call } = setup();
  installation.createFailure = { ok: false, retriable: false, message: 'The agent could not be opened: no such binary.', detail: { kind: 'stranded', sessionId: 'session-7' } };
  const answer = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } }));
  assert.equal(answer.message, 'The agent did not start, and its slot could not be freed, so the session session-7 was kept holding the slot. Release that session to free it. The agent could not be opened: no such binary.');
  assert.equal(answer.retriable, false);
  assert.deepEqual(answer.detail, { kind: 'stranded', sessionId: 'session-7' });
});

test('a release whose work was not kept says the chat\'s session still holds its slot, and the chat stays on it', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } }));
  installation.releaseFailure = { ok: false, retriable: true, message: 'The worktree could not be committed.', detail: { kind: 'workNotKept' } };
  const answer = failureOf(await call('release-chat', { chatId: created.chatId }));
  assert.equal(answer.message, "The agent stopped, but this chat's work in its slot was not kept, so its session still holds the slot and is not released: The worktree could not be committed. Try releasing again.");
  assert.equal(answer.retriable, true);
  assert.equal((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).sessionId, created.sessionId);
  assert.deepEqual(installation.workspaces[0]?.holders, [created.sessionId]);
  installation.releaseFailure = null;
  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: true });
  assert.deepEqual(installation.workspaces[0]?.holders, []);
});

test('a chat record kept before workspaces had slots reads as its workspace, and is resumed in it', async () => {
  const { installation, call } = setup();
  installation.store.seed('chats/old', { id: 'old', title: 'Old', runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project', title: 'project', mountedByChat: true }, model: null, agentDefinitionId: null, personaId: null, sessionId: null, agentSessionId: 'agent-old', createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: 'old', prompt: 'again' }));
  assert.equal(sent.sessionId, 'session-1');
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', workspaceId: 'project', workName: 'chat-old', agentSessionId: 'agent-old' });
  assert.deepEqual(value(await call('release-chat', { chatId: 'old' })), { released: true });
  assert.deepEqual((installation.store.peek('chats/old') as ChatRecord).workspace, { workspaceId: 'project', title: 'project' });
});

test('a chat whose session ended elsewhere is resumed by its next prompt, with the persona not sent again', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', personaId: 'calm', prompt: 'hello' }));
  installation.sessionMap.delete(created.sessionId as string);
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: [{ type: 'text', text: 'again' }] }));
  assert.equal(sent.sessionId, 'session-2');
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', agentSessionId: 'agent-session-1' });
  assert.deepEqual(value(await call<{ sessionId: string }>('resume-chat', { chatId: created.chatId })), { sessionId: 'session-2' });
});

test('a prompt sent while a turn runs is queued', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'long task' }));
  const second = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'and then this' }));
  assert.equal(second.queued, true);
});

test('create-chat refuses bad input by field and runs nothing', async () => {
  const { installation, call } = setup();
  assert.equal(failureOf(await call('create-chat', { workerId: 'w1' })).field, 'runtimeId');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude' })).field, 'workerId');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: [{ type: 'video' }] })).field, 'prompt');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', model: { settings: {} } })).field, 'model');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: 'here' })).field, 'workspace');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'nope', workerId: 'w1' })).message, 'There is no runtime with the id nope. Install it first.');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceProvisionerId: 'git-1', name: 'x' } })).field, 'workspace', 'a workspace is chosen, never made by a chat');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w2', workspace: { workspaceId: 'project' } })).message, "That workspace is on another worker. Choose a workspace on the chat's worker.");
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'nope' } })).message, 'That workspace does not exist.');
  assert.equal(installation.createOptions.length, 0);
  const missing = failureOf(await call('prompt-chat', { chatId: 'nope', prompt: 'x' }));
  assert.equal(missing.field, 'chatId');
  assert.equal(failureOf(await call('prompt-chat', { chatId: 'nope' })).field, 'prompt');
});

test('a session that cannot start answers as the platform did and holds no slot', async () => {
  const { installation, call } = setup();
  installation.runtimes[0]!.reports.w1 = { ready: false, reason: 'Not signed in.', models: [] };
  const answer = await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project' } });
  assert.deepEqual(answer, { ok: false, unavailable: true, message: 'Claude Code is not ready on this worker.' });
  assert.deepEqual(installation.workspaces[0]?.holders, []);
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats, []);
});

test('list-chats answers the most recently prompted first, and remove-chat releases and forgets a chat', async () => {
  const { installation, call } = setup();
  const first = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'First' }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Second' }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  value(await call('prompt-chat', { chatId: first.chatId, prompt: 'bump' }));
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats.map((chat) => chat.title), ['First', 'Second']);
  assert.deepEqual(value(await call('remove-chat', { chatId: second.chatId })), { removed: true });
  assert.ok(installation.released.includes(second.sessionId as string));
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats.map((chat) => chat.title), ['First']);
});

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), `timed out waiting for ${what}`);
}

test('create-chat with wait false answers once the chat is recorded as starting, and the record follows the start to the first prompt', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Tidy the README', wait: false }));
  assert.deepEqual([created.sessionId, created.turn], [null, null]);
  const at = `chats/${created.chatId}`;
  const first = installation.store.peek(at) as ChatRecord;
  assert.equal(first.sessionId, null);
  assert.equal(first.starting?.prompt, 'Tidy the README');
  await until(() => (installation.store.peek(at) as ChatRecord).starting === null, 'the start to finish');
  const chat = installation.store.peek(at) as ChatRecord;
  assert.equal(chat.sessionId, 'session-1');
  assert.equal(chat.startFailure, null);
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, ['Tidy the README']);
});

test('a chat that does not start in the background keeps why, and prompt-chat with wait false starts it again and sends the prompt', async () => {
  const { installation, call } = setup();
  installation.runtimes[0]!.reports.w1 = { ready: false, reason: 'Not signed in.', models: [] };
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello', wait: false }));
  const at = `chats/${created.chatId}`;
  await until(() => (installation.store.peek(at) as ChatRecord).startFailure !== null, 'the failure to be kept');
  assert.equal((installation.store.peek(at) as ChatRecord).startFailure, 'Claude Code is not ready on this worker.');
  installation.runtimes[0]!.reports.w1 = { ready: true, reason: null, models: [] };
  assert.deepEqual(value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'Hello again', wait: false })), { sessionId: null, turnId: null, queued: true });
  await until(() => (installation.store.peek(at) as ChatRecord).sessionId !== null && (installation.store.peek(at) as ChatRecord).starting === null, 'the chat to start again');
  const chat = installation.store.peek(at) as ChatRecord;
  assert.equal(chat.startFailure, null);
  assert.deepEqual(installation.sessionMap.get(chat.sessionId as string)?.prompts, ['Hello again']);
});

test('a turn that ends while no view shows its chat raises a notification; one that ends while a view shows it raises none', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Tidy', prompt: 'Tidy the README' }));
  const session = installation.sessionMap.get(created.sessionId as string)!;
  session.finish(created.turn!.turnId);
  await until(() => installation.notified.length === 1, 'the notification');
  assert.deepEqual(installation.notified[0], { title: 'Tidy: the agent finished', body: 'It waits for your next prompt in Chat.', priority: 'normal' });
  await installation.store.putJson({ key: `seen/${created.chatId}`, value: { at: Date.now() } });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'And the changelog' }));
  session.finish(sent.turnId as string);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(installation.notified.length, 1, 'a chat on screen is not notified');
});

test('create-chat takes the id a view opened the chat\'s tab on, and refuses one that is no id or that a chat has', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { chatId: '0123456789abcdef0123456789abcdef', runtimeId: 'claude', workerId: 'w1', prompt: 'Fix the flaky test' }));
  assert.equal(created.chatId, '0123456789abcdef0123456789abcdef');
  assert.equal((installation.store.peek('chats/0123456789abcdef0123456789abcdef') as ChatRecord).title, 'Fix the flaky test');
  const again = failureOf(await call('create-chat', { chatId: '0123456789abcdef0123456789abcdef', runtimeId: 'claude', workerId: 'w1', prompt: 'Another' }));
  assert.deepEqual([again.field, again.retriable, again.message], ['chatId', false, 'A chat with this id already exists.']);
  assert.equal((installation.store.peek('chats/0123456789abcdef0123456789abcdef') as ChatRecord).title, 'Fix the flaky test', 'the chat that has the id is left as it was');
  for (const chatId of ['a/b', 'x'.repeat(65), 7]) {
    const refused = failureOf(await call('create-chat', { chatId, runtimeId: 'claude', workerId: 'w1' }));
    assert.equal(refused.field, 'chatId', `chatId ${String(chatId)}`);
  }
  assert.equal(installation.createOptions.length, 1, 'no session starts for a chat that is refused');
});

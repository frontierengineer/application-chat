import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Failure, MethodCallContext } from '../../application';
import { registration } from '../host.ts';
import type { ChatRecord, CreateChatOutput, PromptChatOutput } from '../src/shared.ts';
import { RULES } from '../src/spoken.ts';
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
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w2', prompt: 'Fix the flaky test in ci.yml\nand explain why', agentDefinitionId: 'reviewer', model: { modelId: 'opus', settings: { effort: 'high' } } }));
  assert.equal(created.sessionId, 'session-1');
  assert.deepEqual(created.turn, { turnId: 'session-1-turn-1', queued: false });
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w2', agentDefinitionId: 'reviewer', model: { modelId: 'opus', settings: { effort: 'high' } } });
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

test('a chat whose session ended elsewhere is resumed by its next prompt, in the agent\'s own session', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'hello' }));
  installation.sessionMap.delete(created.sessionId as string);
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: [{ type: 'text', text: 'again' }] }));
  assert.equal(sent.sessionId, 'session-2');
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', agentSessionId: 'agent-session-1' });
  assert.deepEqual(value(await call<{ sessionId: string }>('resume-chat', { chatId: created.chatId })), { sessionId: 'session-2' });
});

test('a chat kept with a persona, from before Frontier took Personas out, starts its session with none', async () => {
  const { installation, call } = setup();
  installation.store.seed('chats/kept', { id: 'kept', title: 'Kept', runtimeId: 'claude', workerId: 'w1', workspace: null, model: null, agentDefinitionId: null, personaId: 'calm', sessionId: null, agentSessionId: null, createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: 'kept', prompt: 'again' }));
  assert.equal(sent.sessionId, 'session-1');
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1' });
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
  assert.deepEqual(installation.notified[0], { title: 'Tidy: the agent finished', body: 'It waits for your next prompt in Chat.', priority: 'normal', key: created.chatId }, 'one Notification a chat, its newest');
  await installation.store.putJson({ key: `seen/${created.chatId}`, value: { at: Date.now() } });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'And the changelog' }));
  session.finish(sent.turnId as string);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(installation.notified.length, 1, 'a chat on screen is not notified');
  await installation.store.putJson({ key: `seen/${created.chatId}`, value: { at: 0 } });
  const last = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'And the licence' }));
  session.finish(last.turnId as string);
  await until(() => installation.notified.length === 2, 'the notification of a chat just left');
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

// What each prompt the session was sent tells its agent of real time: nothing, the marker, or the rules with it.
const toldOf = (installation: FakeInstallation, sessionId: string): string[] =>
  installation.sessionMap.get(sessionId)!.prompts.map((prompt) => {
    const told = typeof prompt === 'string' ? [prompt] : prompt.flatMap((part) => (part.type === 'text' && part.text.includes('Real-time voice turn') ? [part.text] : []));
    if (!told.some((text) => text.includes('Real-time voice turn'))) return 'nothing';
    return told.some((text) => text.includes(RULES)) ? 'rules' : 'marker';
  });

test('a chat\'s first spoken turn carries the rules for real time, each later one the marker alone and a typed one nothing, through a release and a restart of the Host', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello' }));
  const at = `chats/${created.chatId}`;
  assert.equal((installation.store.peek(at) as ChatRecord).spokenRules ?? null, null, 'a chat never spoken to is told nothing');
  const say = async (prompt: string, spoken = true) => {
    const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt, spoken }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    return sent;
  };
  await say('Now run it.');
  await say('And again.');
  await say('A typed one', false);
  await say('One more.');
  assert.deepEqual(toldOf(installation, 'session-1'), ['nothing', 'rules', 'marker', 'nothing', 'marker']);
  assert.deepEqual(installation.sessionMap.get('session-1')!.prompts[3], 'A typed one', 'a typed prompt goes as it was written');
  assert.equal((installation.store.peek(at) as ChatRecord).spokenRules?.agentSessionId, 'agent-session-1');
  value(await call('release-chat', { chatId: created.chatId }));
  await say('Back again.');
  assert.deepEqual(toldOf(installation, 'session-2'), ['marker'], 'the resumed conversation still holds them');
  assert.equal((installation.store.peek(at) as ChatRecord).title, 'Hello');
});

test('an agent whose conversation began afresh, or was compacted or cleared, is sent the rules again with the next spoken turn', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1' }));
  const session = installation.sessionMap.get('session-1')!;
  const turn = async (prompt: string, contextUsed: number, spoken = true) => {
    const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt, spoken }));
    session.finish(sent.turnId as string, 'end_turn', contextUsed);
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await turn('one', 40_000);
  await turn('two', 90_000);
  await turn('three, cancelled, which the agent counts as zero', 0);
  await turn('four', 60_000);
  assert.deepEqual(toldOf(installation, 'session-1'), ['rules', 'marker', 'marker', 'marker']);
  await turn('five, in which the agent compacts by itself', 30_000);
  await turn('six', 31_000);
  await turn('seven', 32_000);
  assert.deepEqual(toldOf(installation, 'session-1').slice(4), ['marker', 'rules', 'marker']);
  await turn('/compact', 32_000, false);
  await turn('eight', 20_000);
  await turn('nine', 20_000);
  assert.deepEqual(toldOf(installation, 'session-1').slice(7), ['nothing', 'rules', 'marker']);
  session.agentId = 'agent-afresh';
  await turn('ten', 5_000);
  await turn('eleven', 5_000);
  assert.deepEqual(toldOf(installation, 'session-1').slice(10), ['rules', 'marker']);
});

test('rules in a queued turn count only once the agent begins it: one cancelled or replaced while it waits leaves them to the next', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'long task' }));
  const session = installation.sessionMap.get('session-1')!;
  const say = async (prompt: string) => value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt, spoken: true }));
  const first = await say('one');
  assert.equal(first.queued, true);
  await session.cancel(first.turnId as string);
  await say('two');
  const third = await say('three');
  assert.deepEqual(toldOf(installation, 'session-1'), ['nothing', 'rules', 'rules', 'rules']);
  session.finish(created.turn!.turnId);
  await until(() => Boolean((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).spokenRules), 'the rules to be held');
  session.finish(third.turnId as string);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await say('four');
  assert.equal(toldOf(installation, 'session-1').at(-1), 'marker');
});

test('the rules for real time go again with the next spoken turn when the turn that carried them failed, even at once', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1' }));
  const session = installation.sessionMap.get('session-1')!;
  const say = async (prompt: string) => value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt, spoken: true }));
  const heldNow = () => (installation.store.peek(`chats/${created.chatId}`) as ChatRecord).spokenRules ?? null;
  const first = await say('one');
  await until(() => heldNow() !== null, 'the rules to be held');
  session.fail(first.turnId as string, 'The model did not answer.');
  await until(() => heldNow() === null, 'the rules to be let go');
  installation.agent = (_session, turnId) => session.fail(turnId, 'The model did not answer.');
  await say('two');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(heldNow(), null, 'a turn that failed before its prompt was answered holds nothing');
  installation.agent = () => undefined;
  const third = await say('three');
  session.finish(third.turnId as string);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await say('four');
  assert.deepEqual(toldOf(installation, 'session-1'), ['rules', 'rules', 'rules', 'marker']);
});

test('a released chat started again by a spoken turn in the background keeps the person\'s words alone as the prompt it starts with', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello' }));
  value(await call('release-chat', { chatId: created.chatId }));
  installation.createDelay = 20;
  value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'Carry on.', spoken: true, wait: false }));
  const at = `chats/${created.chatId}`;
  await until(() => Boolean((installation.store.peek(at) as ChatRecord).starting), 'the start to be recorded');
  assert.equal((installation.store.peek(at) as ChatRecord).starting?.prompt, 'Carry on.');
  await until(() => (installation.store.peek(at) as ChatRecord).starting === null, 'the start to finish');
  assert.deepEqual(toldOf(installation, 'session-2'), ['rules']);
});

const usageIn = (installation: FakeInstallation, chatId: string) => {
  const usage = (installation.store.peek(`chats/${chatId}`) as ChatRecord).usage;
  return usage ? [usage.agentSessionId, usage.contextUsed, usage.costAmount] : null;
};
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test('what each turn reports of its context and cost is kept with the chat, a zero or nothing never in place of a real one, through a release', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1' }));
  const turn = async (contextUsed: number | null, stopReason: 'end_turn' | 'cancelled' = 'end_turn') => {
    const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'go' }));
    installation.sessionMap.get(sent.sessionId as string)!.finish(sent.turnId as string, stopReason, contextUsed);
    await settle();
    return usageIn(installation, created.chatId);
  };
  assert.equal(usageIn(installation, created.chatId), null);
  assert.deepEqual(await turn(48_000), ['agent-session-1', 48_000, 0.01]);
  assert.deepEqual(await turn(0, 'cancelled'), ['agent-session-1', 48_000, 0.02], 'a turn counted as zero changes the cost alone');
  assert.deepEqual(await turn(null), ['agent-session-1', 48_000, 0.02]);
  assert.deepEqual(await turn(9_000), ['agent-session-1', 9_000, 0.04], 'a smaller one, as after a compaction, is newer');
  assert.equal((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).usage?.contextWindow, 200_000);
  value(await call('release-chat', { chatId: created.chatId }));
  assert.deepEqual(usageIn(installation, created.chatId), ['agent-session-1', 9_000, 0.04]);
  assert.deepEqual(await turn(0), ['agent-session-1', 9_000, 0.01], 'the chat resumed goes on in the same conversation');
});

test('a new conversation forgets what the last one used: one the agent begins under another id, and one a command starts, once its turn begins', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1' }));
  const session = installation.sessionMap.get('session-1')!;
  const send = async (prompt: string) => value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt })).turnId as string;
  const finish = async (turnId: string, contextUsed: number | null) => {
    session.finish(turnId, 'end_turn', contextUsed);
    await settle();
    return usageIn(installation, created.chatId);
  };
  await finish(await send('one'), 48_000);
  session.agentId = 'agent-afresh';
  assert.equal(await finish(await send('two'), 0).then((usage) => usage?.[1]), 0, 'a context of the other conversation is not taken for this one\'s');
  assert.deepEqual(await finish(await send('three'), 7_000), ['agent-afresh', 7_000, 0.03]);

  for (const command of ['/clear', '/new', '/reset']) {
    const running = await send('a long one');
    const clearing = await send(command);
    await settle();
    assert.notEqual(usageIn(installation, created.chatId), null, `${command} waits for the turn before it`);
    assert.equal(await finish(running, 50_000), null, `${command} began, after the turn before it reported`);
    assert.equal(await finish(clearing, null), null, command);
    assert.equal((await finish(await send('and on'), 3_000))?.[1], 3_000, command);
  }
  const compacting = await send('/compact');
  assert.equal((await finish(compacting, null))?.[1], 3_000, 'a compaction goes on with the conversation');
});

test('the record keeps the newest report and every other change when turns end, a view renames and a Surface prompts at once', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Tidy', prompt: 'one' }));
  const at = `chats/${created.chatId}`;
  const session = installation.sessionMap.get('session-1')!;
  const second = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'two' }));
  // The write of the first report is held up while all else happens.
  const { store } = installation;
  const put = store.putJsonEntry.bind(store);
  let held = false;
  store.putJsonEntry = async (options) => {
    if (!held) {
      held = true;
      await settle(30);
    }
    return put(options);
  };
  session.finish(created.turn!.turnId, 'end_turn', 20_000);
  session.finish(second.turnId as string, 'end_turn', 30_000);
  value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'three' }));
  const read = await store.getJsonEntry<ChatRecord>(at);
  assert.ok(read.ok && read.value);
  assert.ok((await put({ key: at, value: { ...read.value.value, title: 'Tidy up' }, revision: read.value.revision })).ok);
  await settle(80);
  const chat = store.peek(at) as ChatRecord;
  assert.deepEqual([chat.title, chat.usage?.contextUsed, chat.usage?.costAmount], ['Tidy up', 30_000, 0.02]);
  assert.ok(session.prompts.includes('three'));
});

test('a chat recorded before its usage was kept takes it from its next turn', async () => {
  const { installation, call } = setup();
  installation.agent = () => undefined;
  installation.store.seed('chats/old', { id: 'old', title: 'Old', runtimeId: 'claude', workerId: 'w1', workspace: null, model: null, agentDefinitionId: null, personaId: null, sessionId: null, agentSessionId: 'agent-old', createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: 'old', prompt: 'again' }));
  installation.sessionMap.get(sent.sessionId as string)!.finish(sent.turnId as string, 'end_turn', 12_000);
  await settle();
  assert.deepEqual(usageIn(installation, 'old'), ['agent-old', 12_000, 0.01]);
});

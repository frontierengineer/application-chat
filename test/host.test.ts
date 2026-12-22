import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Failure, MethodCallContext } from '../../application';
import { registration } from '../host.ts';
import type { ChatRecord, CreateChatOutput, PromptChatOutput } from '../src/shared.ts';
import { RULES } from '../src/spoken.ts';
import { FakeInstallation, FakeSession, fakeProject } from './fake-installation.ts';

const translations = (JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> }).en;

function setup() {
  const installation = new FakeInstallation();
  installation.host = registration;
  installation.workers.push({ id: 'w1', title: 'Laptop', connected: true }, { id: 'w2', title: 'Build server', connected: true });
  installation.addRuntime('claude', 'Claude Code', ['w1', 'w2']);
  installation.projects.push(fakeProject('frontier', 'w1', '/repo', ['fix-login']));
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
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w2', name: 'Fix the flaky test in ci.yml', agentDefinitionId: 'reviewer', model: { modelId: 'opus', settings: { effort: 'high' } } }, 'the session is named as the chat is');
  const chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.title, 'Fix the flaky test in ci.yml');
  assert.equal(chat.sessionId, 'session-1');
  assert.equal(chat.agentSessionId, 'agent-session-1');
  assert.equal(chat.project, null, 'a chat with no project works in a folder of its own');
  assert.ok(chat.lastPromptAt);
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, ['Fix the flaky test in ci.yml\nand explain why']);
});

test('create-chat in a project starts its session in a new worktree, its branch named from the work name, and every later session of the chat works there again', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier', workName: 'Fix login' }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code', projectId: 'frontier', workName: 'Fix login' });
  assert.equal(created.turn, null);
  let chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.deepEqual(chat.project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:fix-login-2', branch: 'fix-login-2', workName: 'Fix login' }, 'the record keeps the worktree made for it and the branch Frontier named, fix-login being taken');
  assert.equal(chat.title, 'Chat with Claude Code');

  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: true });
  assert.deepEqual(installation.ended, ['session-1']);
  chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.sessionId, null);
  assert.ok(chat.releasedAt);
  assert.deepEqual(chat.project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:fix-login-2', branch: 'fix-login-2', workName: 'Fix login' }, 'an ended chat keeps its worktree');
  assert.equal(chat.agentSessionId, 'agent-session-1');

  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'carry on' }));
  assert.equal(sent.sessionId, 'session-2');
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code', agentSessionId: 'agent-session-1' }, 'resuming the conversation names neither project nor workspace, as it works where it began');
  assert.equal(installation.sessionMap.get('session-2')?.workspaceId(), 'frontier:fix-login-2');
  chat = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.equal(chat.sessionId, 'session-2');
  assert.equal(chat.releasedAt, null);
  assert.equal(chat.project?.workspaceId, 'frontier:fix-login-2');
  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: true });
  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: false });
});

test('a chat in a project with no work name takes the branch Frontier names, and one whose agent gave no conversation starts again in that same worktree', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code', projectId: 'frontier' });
  const record = installation.store.peek(`chats/${created.chatId}`) as ChatRecord;
  assert.deepEqual(record.project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:carve-lantern', branch: 'carve-lantern', workName: null });
  installation.store.seed(`chats/${created.chatId}`, { ...record, sessionId: null, agentSessionId: null, releasedAt: 1 });
  value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'again' }));
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code', workspaceId: 'frontier:carve-lantern' }, 'ended work continues in its own worktree, never a new one');
  assert.deepEqual(installation.projects[0]?.workspaces.map((workspace) => workspace.branch), [null, 'fix-login', 'carve-lantern']);
});

test('create-chat on a branch that exists starts its session in a new worktree on it, and a Frontier that passes the branch over has the session it made taken back', async () => {
  const { installation, call } = setup();
  installation.projects[0]!.branches = ['main', 'release-2'];
  const input = { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier', branch: 'release-2' };
  const created = value(await call<CreateChatOutput>('create-chat', input));
  assert.deepEqual(installation.createOptions[0], { ...input, name: 'Chat with Claude Code' });
  assert.deepEqual((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:release-2', branch: 'release-2', workName: null, onBranch: 'release-2' });
  const taken = failureOf(await call('create-chat', input));
  assert.deepEqual([taken.field, taken.message], ['branch', 'release-2 is checked out already.']);
  assert.equal(failureOf(await call('create-chat', { ...input, branch: 7 })).field, 'branch');
  assert.equal(failureOf(await call('create-chat', { ...input, workName: 'fix-login' })).field, 'branch');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', branch: 'main' })).field, 'branch');

  installation.beforeBranches = true;
  const made = installation.createOptions.length;
  const older = failureOf(await call('create-chat', { ...input, branch: 'main' }));
  assert.deepEqual([older.field, older.message], ['branch', 'This Frontier makes no worktree on a branch that exists, so the chat was not started on main. Update Frontier, or start on a new branch.']);
  assert.equal(installation.createOptions.length, made + 1);
  assert.deepEqual([[...installation.sessionMap.keys()], installation.deleted], [['session-1'], ['session-2']], 'nothing it made is left');
  assert.deepEqual(await installation.store.list('chats/'), { ok: true, value: [`chats/${created.chatId}`] });
});

test('a chat may share a workspace of a project: its own checkout, or another session\'s worktree, on its branch', async () => {
  const { installation, call } = setup();
  const inCheckout = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspaceId: 'frontier:checkout', prompt: 'Read the README' }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Read the README', workspaceId: 'frontier:checkout' });
  assert.deepEqual((installation.store.peek(`chats/${inCheckout.chatId}`) as ChatRecord).project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:checkout', branch: null, workName: null });
  assert.equal(installation.sessionMap.get('session-1')?.directory(), '/repo');
  const inWorktree = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', workspaceId: 'frontier:fix-login' }));
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code', workspaceId: 'frontier:fix-login' });
  assert.deepEqual((installation.store.peek(`chats/${inWorktree.chatId}`) as ChatRecord).project, { projectId: 'frontier', title: 'frontier', workspaceId: 'frontier:fix-login', branch: 'fix-login', workName: null });
  assert.deepEqual(installation.projects[0]?.workspaces.map((workspace) => workspace.sessionIds), [['session-1'], ['session-2']]);
});

test('a session kept after its agent did not open and its worktree could not be removed is named for the person to end and delete', async () => {
  const { installation, call } = setup();
  installation.createFailure = { ok: false, retriable: false, message: 'The agent could not be opened: no such binary.', detail: { kind: 'stranded', sessionId: 'session-7' } };
  const answer = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' }));
  assert.equal(answer.message, 'The agent did not start, and the worktree made for it could not be removed, so the session session-7 was kept, inactive. Ending and deleting that session removes the worktree. The agent could not be opened: no such binary.');
  assert.equal(answer.retriable, false);
  assert.deepEqual(answer.detail, { kind: 'stranded', sessionId: 'session-7' });
  installation.sessionMap.set('session-7', new FakeSession(installation, 'session-7', { runtimeId: 'claude', workerId: 'w1', name: 'Chat with Claude Code' }, { projectId: null, workspaceId: null, directory: '/kept', branch: null }));
  assert.match(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' })).message, /so the session “Chat with Claude Code” was kept, inactive\./, 'a session Frontier names is said by its name');
});

test('release-chat, the older name of end-chat, ends a chat and answers in its older word, and list-chats says when under both names', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' }));
  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: true });
  assert.deepEqual(value(await call('release-chat', { chatId: created.chatId })), { released: false });
  assert.deepEqual(installation.ended, ['session-1']);
  const [listed] = value(await call<{ chats: { endedAt: number | null; releasedAt: number | null }[] }>('list-chats', {})).chats;
  assert.ok(typeof listed?.endedAt === 'number' && listed.endedAt === listed.releasedAt);
  assert.equal((await call('release-chat', { chatId: 'nowhere' }) as { ok: boolean }).ok, false);
});

test('an end Frontier refused is answered as it said, and the chat stays on its session', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' }));
  installation.endFailure = { ok: false, retriable: true, message: 'The worker refused to stop the agent.' };
  const answer = failureOf(await call('end-chat', { chatId: created.chatId }));
  assert.equal(answer.message, 'The worker refused to stop the agent.');
  assert.equal(answer.retriable, true);
  assert.equal((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).sessionId, created.sessionId);
  installation.endFailure = null;
  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: true });
});

test('a change to a chat that meets another saved at the same moment each time it is tried says so, retriable, and nothing of what to do', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' }));
  installation.store.putJsonEntry = async () => ({ ok: false, message: 'The key changed.', retriable: true, detail: { revision: 'elsewhere' } });
  const answer = failureOf(await call('release-chat', { chatId: created.chatId }));
  assert.deepEqual([answer.message, answer.retriable], ['Another change to this chat was being saved at the same moment.', true]);
});

test('a chat record kept before Frontier had projects resumes where its conversation began, and without one in a folder of its own', async () => {
  const { installation, call } = setup();
  installation.store.seed('chats/old', { id: 'old', title: 'Old', runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project', title: 'project', mountedByChat: true }, model: null, agentDefinitionId: null, personaId: null, sessionId: null, agentSessionId: 'agent-old', createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: 'old', prompt: 'again' }));
  assert.equal(sent.sessionId, 'session-1');
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Old', agentSessionId: 'agent-old' });
  assert.deepEqual(value(await call('end-chat', { chatId: 'old' })), { ended: true });
  installation.store.seed('chats/older', { id: 'older', title: 'Older', runtimeId: 'claude', workerId: 'w1', workspace: { workspaceId: 'project', title: 'project' }, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  value(await call<PromptChatOutput>('prompt-chat', { chatId: 'older', prompt: 'again' }));
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'Older' });
});

test('a chat whose session ended elsewhere is resumed by its next prompt, in the agent\'s own session', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'hello' }));
  installation.sessionMap.delete(created.sessionId as string);
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: [{ type: 'text', text: 'again' }] }));
  assert.equal(sent.sessionId, 'session-2');
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'hello', agentSessionId: 'agent-session-1' });
  assert.deepEqual(value(await call<{ sessionId: string }>('resume-chat', { chatId: created.chatId })), { sessionId: 'session-2' });
});

test('a chat kept with a persona, from before Frontier took Personas out, starts its session with none', async () => {
  const { installation, call } = setup();
  installation.store.seed('chats/kept', { id: 'kept', title: 'Kept', runtimeId: 'claude', workerId: 'w1', workspace: null, model: null, agentDefinitionId: null, personaId: 'calm', sessionId: null, agentSessionId: null, createdAt: 1, lastPromptAt: null, releasedAt: 2 });
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: 'kept', prompt: 'again' }));
  assert.equal(sent.sessionId, 'session-1');
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Kept' });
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
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 5 })).field, 'projectId');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspaceId: ['frontier:checkout'] })).field, 'workspaceId');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier', workName: 7 })).field, 'workName');
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'nope', workerId: 'w1' })).message, 'There is no runtime with the id nope.');
  const both = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier', workspaceId: 'frontier:checkout' }));
  assert.deepEqual([both.field, both.message], ['projectId', 'Name a project, for a new worktree of it, or a workspace to share, not both.']);
  const unnamed = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspaceId: 'frontier:checkout', workName: 'fix-login' }));
  assert.deepEqual([unnamed.field, unnamed.message], ['workName', "A work name names a new worktree's branch, so it goes with a project."]);
  const elsewhere = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w2', projectId: 'frontier' }));
  assert.deepEqual([elsewhere.field, elsewhere.message], ['projectId', 'That project is on another worker.']);
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'nope' })).message, 'That project does not exist.');
  const shared = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w2', workspaceId: 'frontier:checkout' }));
  assert.deepEqual([shared.field, shared.message], ['workspaceId', 'That workspace is on another worker.']);
  assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', workspaceId: 'nope' })).message, 'No project has that workspace.');
  assert.equal(installation.createOptions.length, 0);
  const missing = failureOf(await call('prompt-chat', { chatId: 'nope', prompt: 'x' }));
  assert.equal(missing.field, 'chatId');
  assert.equal(failureOf(await call('prompt-chat', { chatId: 'nope' })).field, 'prompt');
});

test('a session that cannot start answers as the platform did, and leaves no chat and no worktree', async () => {
  const { installation, call } = setup();
  installation.runtimes[0]!.reports.w1 = { ready: false, reason: 'Not signed in.', models: [] };
  const answer = await call('create-chat', { runtimeId: 'claude', workerId: 'w1', projectId: 'frontier' });
  assert.deepEqual(answer, { ok: false, unavailable: true, message: 'Claude Code is not ready on this worker.' });
  assert.equal(installation.projects[0]?.workspaces.length, 2);
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats, []);
});

test('list-chats answers the most recently prompted first, and remove-chat ends and forgets a chat', async () => {
  const { installation, call } = setup();
  const first = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'First' }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Second' }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  value(await call('prompt-chat', { chatId: first.chatId, prompt: 'bump' }));
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats.map((chat) => chat.title), ['First', 'Second']);
  assert.deepEqual(value(await call('remove-chat', { chatId: second.chatId })), { removed: true });
  assert.ok(installation.ended.includes(second.sessionId as string));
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

// A start held at its session's opening until the test lets it go, and a clock the test moves on.
const turnsOfTheLoop = async (): Promise<void> => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
function held(t: TestContext, installation: FakeInstallation) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let open: () => void = () => undefined;
  installation.createHold = new Promise((resolve) => { open = resolve; });
  return {
    pass: async (milliseconds: number) => { t.mock.timers.tick(milliseconds); await turnsOfTheLoop(); },
    open: async () => { open(); await turnsOfTheLoop(); },
  };
}

test('a chat that starts keeps the last step its session took, and after 30 seconds that its agent has not connected yet, cancelling nothing; both go as the agent opens', async (t) => {
  const { installation, call } = setup();
  const start = held(t, installation);
  installation.createSteps = ['Making the worktree carve-lantern', 'Launching Claude Code'];
  const { chatId } = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Tidy the README', wait: false }));
  const record = () => installation.store.peek(`chats/${chatId}`) as ChatRecord;
  await turnsOfTheLoop();
  assert.deepEqual([record().starting?.step, record().starting?.late, record().starting?.prompt], ['Launching Claude Code', undefined, 'Tidy the README']);
  const early = failureOf(await call('prompt-chat', { chatId, prompt: 'And the CHANGELOG' }));
  assert.deepEqual([early.message, early.retriable], ["This chat's agent is still starting.", true], 'a prompt while it starts is refused, saying so and nothing of when to send it');
  await start.pass(29_999);
  assert.equal(record().starting?.late, undefined);
  await start.pass(1);
  assert.deepEqual([record().starting?.step, record().starting?.late], ['Launching Claude Code', true]);
  assert.deepEqual([installation.ended, installation.createOptions.length], [[], 1], 'nothing is cancelled or started again');
  await start.open();
  assert.deepEqual([record().starting, record().startFailure, record().sessionId], [null, null, 'session-1']);
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, ['Tidy the README']);
  await start.pass(60_000);
  assert.equal(record().starting, null, 'a start that ended is never late');
});

test('an ended chat that starts again keeps its steps and its lateness too, and runs on the session it started', async (t) => {
  const { installation, call } = setup();
  const { chatId } = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello' }));
  value(await call('end-chat', { chatId }));
  const start = held(t, installation);
  installation.createSteps = ['Launching Claude Code'];
  value(await call('resume-chat', { chatId, wait: false }));
  const record = () => installation.store.peek(`chats/${chatId}`) as ChatRecord;
  await turnsOfTheLoop();
  await start.pass(30_000);
  assert.deepEqual([record().starting?.step, record().starting?.late], ['Launching Claude Code', true]);
  await start.open();
  assert.deepEqual([record().starting, record().sessionId, record().releasedAt], [null, 'session-2', null]);
  assert.deepEqual(installation.ended, ['session-1'], 'the session it started is kept');
});

test('a chat ended while its agent starts stays ended: the session made for it is ended as it opens, and nothing is sent', async (t) => {
  const { installation, call } = setup();
  const start = held(t, installation);
  const { chatId } = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello', wait: false }));
  await turnsOfTheLoop();
  value(await call('end-chat', { chatId }));
  await start.open();
  const chat = installation.store.peek(`chats/${chatId}`) as ChatRecord;
  assert.deepEqual([chat.sessionId, chat.starting, chat.startFailure], [null, null, null]);
  assert.deepEqual([installation.ended, installation.endedSessions.get('session-1')?.prompts], [['session-1'], []]);
});

const startingRecord = (more: Partial<ChatRecord>): ChatRecord => ({
  id: 'lost', title: 'Lost', runtimeId: 'claude', workerId: 'w1', project: null, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null,
  createdAt: 1, lastPromptAt: null, releasedAt: null, starting: { since: 1, prompt: null }, startFailure: null, unsent: null, ...more,
});

test('settle-start leaves a start that runs, and ends one whose Host stopped under it: failed, its prompt kept to send again, or running where its session is and was sent it', async (t) => {
  const { installation, call } = setup();
  const start = held(t, installation);
  const { chatId } = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello', wait: false }));
  await turnsOfTheLoop();
  assert.deepEqual(await call('settle-start', { chatId }), { starting: true });
  assert.notEqual((installation.store.peek(`chats/${chatId}`) as ChatRecord).starting, null);
  await start.open();
  assert.deepEqual(await call('settle-start', { chatId }), { starting: false });

  installation.store.seed('chats/lost', startingRecord({ starting: { since: 1, prompt: 'Tidy the README', step: 'Launching Claude Code', late: true } }));
  assert.deepEqual(await call('settle-start', { chatId: 'lost' }), { starting: false });
  const lost = installation.store.peek('chats/lost') as ChatRecord;
  assert.deepEqual([lost.starting, lost.startFailure, lost.unsent], [null, 'Frontier stopped while the agent was starting.', { prompt: 'Tidy the README', refused: [], kinds: [] }]);
  installation.createHold = null;
  value(await call('resume-chat', { chatId: 'lost' }));
  assert.equal((installation.store.peek('chats/lost') as ChatRecord).startFailure, null, 'it starts again at once');

  installation.store.seed('chats/lost', startingRecord({ sessionId: 'session-1' }));
  assert.deepEqual(await call('settle-start', { chatId: 'lost' }), { starting: false });
  const live = installation.store.peek('chats/lost') as ChatRecord;
  assert.deepEqual([live.starting, live.startFailure, live.sessionId], [null, null, 'session-1']);

  installation.sessionMap.get('session-1')!.promptedAt = 5;
  installation.store.seed('chats/lost', startingRecord({ sessionId: 'session-1', starting: { since: 1, prompt: 'Hello' } }));
  await call('settle-start', { chatId: 'lost' });
  assert.deepEqual([(installation.store.peek('chats/lost') as ChatRecord).startFailure, (installation.store.peek('chats/lost') as ChatRecord).unsent], [null, null], 'its prompt was sent');
});

test('a turn that ends raises no notification, the chat on screen or not', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Tidy', prompt: 'Tidy the README' }));
  const session = installation.sessionMap.get(created.sessionId as string)!;
  session.finish(created.turn!.turnId);
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'And the changelog' }));
  session.finish(sent.turnId as string);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(installation.notified, []);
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

test('a chat\'s first spoken turn carries the rules for real time, each later one the marker alone and a typed one nothing, through its ending and a restart of the Host', async () => {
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
  value(await call('end-chat', { chatId: created.chatId }));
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

test('an ended chat started again by a spoken turn in the background keeps the person\'s words alone as the prompt it starts with', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Hello' }));
  value(await call('end-chat', { chatId: created.chatId }));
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

test('what each turn reports of its context and cost is kept with the chat, a zero or nothing never in place of a real one, through its ending', async () => {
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
  value(await call('end-chat', { chatId: created.chatId }));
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

// Lets every promise the methods left running settle, where setTimeout is the test's own.
const drained = async (): Promise<void> => {
  for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('a chat starts with the runtime options chosen, which its record keeps, so a chat resumed on a fresh session starts with them again; options that are not an object of text, numbers and booleans are refused', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Fix the flaky test', runtimeOptions: { confined: true, frontierTools: 'open_page' } }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Fix the flaky test', runtimeOptions: { confined: true, frontierTools: 'open_page' } });
  assert.deepEqual((installation.store.peek(`chats/${created.chatId}`) as ChatRecord).runtimeOptions, { confined: true, frontierTools: 'open_page' });
  value(await call('end-chat', { chatId: created.chatId }));
  value(await call('resume-chat', { chatId: created.chatId }));
  assert.deepEqual(installation.createOptions[1]?.runtimeOptions, { confined: true, frontierTools: 'open_page' });
  value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'No options', runtimeOptions: {} }));
  assert.deepEqual(installation.createOptions[2], { runtimeId: 'claude', workerId: 'w1', name: 'No options' }, 'no option chosen names none');
  for (const runtimeOptions of ['confined', ['confined'], { confined: { deep: true } }, { confined: null }]) {
    assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', runtimeOptions })).field, 'runtimeOptions');
  }
});

test('a chat starts in the permission mode chosen, which its record keeps through a change and its ending, so a chat resumed on a fresh session starts in it again', async () => {
  const { installation, call } = setup();
  installation.runtimes[0]!.permissionModes = ['ask', 'auto', 'allow'];
  installation.addRuntime('opencode', 'OpenCode', ['w1']);
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Fix the flaky test', permissionMode: 'ask' }));
  assert.deepEqual(installation.createOptions[0], { runtimeId: 'claude', workerId: 'w1', name: 'Fix the flaky test', permissionMode: 'ask' });
  const at = `chats/${created.chatId}`;
  assert.equal((installation.store.peek(at) as ChatRecord).permissionMode, 'ask');
  assert.equal(installation.sessionMap.get('session-1')?.permissionMode(), 'ask');

  // The person changes it while the session runs, elsewhere than in Chat: ending it keeps the session's own.
  assert.deepEqual(await installation.sessionMap.get('session-1')!.setPermissionMode('auto'), { ok: true, value: undefined });
  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: true });
  assert.equal((installation.store.peek(at) as ChatRecord).permissionMode, 'auto');
  const sent = value(await call<PromptChatOutput>('prompt-chat', { chatId: created.chatId, prompt: 'carry on' }));
  assert.deepEqual(installation.createOptions[1], { runtimeId: 'claude', workerId: 'w1', name: 'Fix the flaky test', agentSessionId: 'agent-session-1', permissionMode: 'auto' });
  assert.equal(installation.sessionMap.get(sent.sessionId as string)?.permissionMode(), 'auto');

  // A chat started naming none starts in Frontier's default, and its record names none.
  const plain = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1' }));
  assert.equal((installation.store.peek(`chats/${plain.chatId}`) as ChatRecord).permissionMode, undefined);
  assert.equal(installation.createOptions[2]?.permissionMode, undefined);

  const unknown = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', permissionMode: 'sometimes' }));
  assert.equal(unknown.field, 'permissionMode');
  assert.equal(unknown.message, translations['error.permission_mode']);
  const notOffered = failureOf(await call('create-chat', { runtimeId: 'opencode', workerId: 'w1', permissionMode: 'auto' }));
  assert.equal(notOffered.field, 'permissionMode');
  assert.equal(notOffered.message, 'OpenCode does not offer Auto.');
  assert.equal(installation.createOptions.length, 3, 'a mode refused starts nothing');
});

test('a request a chat\'s agent holds a minute unanswered raises one notification keyed by its session, which a second request replaces and its answer withdraws; one answered sooner raises none', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-19T12:00:00Z') });
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Flaky test', prompt: 'Fix the flaky test', permissionMode: 'ask' }));
  const session = installation.sessionMap.get(created.sessionId as string)!;
  await drained();

  session.ask({ requestId: 'r1', callId: 'c1', title: 'npm test', toolKind: 'execute' });
  await drained();
  context.mock.timers.tick(59_999);
  await drained();
  assert.deepEqual(installation.notified, [], 'a person who is watching answers within the minute, and is not pinged');
  context.mock.timers.tick(1);
  await drained();
  assert.deepEqual(installation.notified, [{ title: '“Flaky test” waits for your approval', body: 'npm test', priority: 'normal', key: `permission:${session.id}` }]);
  context.mock.timers.tick(120_000);
  await drained();
  assert.equal(installation.notified.length, 1, 'one request raises one notification, however long it waits');

  // A second request of the same session takes the first one's place, by its key.
  session.ask({ requestId: 'r2', callId: 'c2', title: 'Edit src/login.ts', toolKind: 'edit' });
  context.mock.timers.tick(60_000);
  await drained();
  assert.deepEqual(installation.notified.slice(1), [{ title: '“Flaky test” waits for your approval', body: 'Edit src/login.ts', priority: 'normal', key: `permission:${session.id}` }]);

  // One answered, or settled, within the minute raises none.
  session.ask({ requestId: 'r3', callId: 'c3', title: 'git push', toolKind: 'execute' });
  context.mock.timers.tick(30_000);
  assert.deepEqual(await session.answerPermission('r3', 'reject'), { ok: true, value: undefined });
  session.ask({ requestId: 'r4', callId: 'c4', title: 'rm -rf dist', toolKind: 'delete' });
  context.mock.timers.tick(10_000);
  session.settle('r4', 'canceled');
  context.mock.timers.tick(120_000);
  await drained();
  assert.equal(installation.notified.length, 2);
  assert.deepEqual([...installation.shownNotifications.keys()], ['notification-2'], 'the second request\'s took the first one\'s place');

  // The one shown answered, the request that still waits from before is raised again in its place; that one settled
  // too, the notification is withdrawn.
  assert.deepEqual(await session.answerPermission('r2', 'allow'), { ok: true, value: undefined });
  await drained();
  assert.deepEqual(installation.notified.slice(2), [{ title: '“Flaky test” waits for your approval', body: 'npm test', priority: 'normal', key: `permission:${session.id}` }]);
  assert.deepEqual(installation.withdrawn, [], 'one taking its place needs none withdrawn');
  session.settle('r1', 'canceled');
  await drained();
  assert.deepEqual(installation.withdrawn, ['notification-3']);
  assert.deepEqual([...installation.shownNotifications.keys()], [], 'nothing waits, so nothing says it does');
  assert.equal(installation.notified.length, 3);
});

test('a request answered while its notification is being made has it withdrawn once made', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-19T12:00:00Z') });
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Slow', prompt: 'Fix it', permissionMode: 'ask' }));
  const session = installation.sessionMap.get(created.sessionId as string)!;
  let release = (): void => undefined;
  installation.notificationHold = new Promise((resolve) => { release = resolve; });
  session.ask({ requestId: 'r1', callId: 'c1', title: 'npm test', toolKind: 'execute' });
  await drained();
  context.mock.timers.tick(60_000);
  await drained();
  assert.equal(installation.notified.length, 1);
  assert.deepEqual(await session.answerPermission('r1', 'allow'), { ok: true, value: undefined });
  await drained();
  release();
  await drained();
  assert.deepEqual(installation.withdrawn, ['notification-1']);
  assert.deepEqual([...installation.shownNotifications.keys()], []);
});

test('a request held since before Chat followed its session, as after the Host restarted, raises its notification once the chat is resumed, at once when it already waited a minute', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-19T12:00:00Z') });
  const { installation, call } = setup();
  installation.agent = () => undefined;
  installation.store.seed('chats/held', { id: 'held', title: 'Held', runtimeId: 'claude', workerId: 'w1', project: null, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: 1, lastPromptAt: null, releasedAt: null });
  const sessions = installation.context(translations).sessions as { create(options: unknown): Promise<{ ok: true; value: { id: string } }> };
  const made = await sessions.create({ runtimeId: 'claude', workerId: 'w1', permissionMode: 'ask' });
  installation.store.seed('chats/held', { ...(installation.store.peek('chats/held') as ChatRecord), sessionId: made.value.id });
  const session = installation.sessionMap.get(made.value.id)!;
  session.ask({ requestId: 'r1', callId: 'c1', title: 'rm -rf dist/*', toolKind: 'execute', askedAt: Date.now() - 90_000 });
  assert.deepEqual(value(await call('resume-chat', { chatId: 'held' })), { sessionId: made.value.id });
  await drained();
  assert.deepEqual(installation.notified, [{ title: '“Held” waits for your approval', body: 'rm -rf dist/\\*', priority: 'normal', key: `permission:${session.id}` }], 'the body is Markdown, so the agent\'s words keep their marks');
});

test('a chat ended while its agent holds a request raises nothing for it afterwards, and withdraws one raised; one Frontier would not end keeps it', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-19T12:00:00Z') });
  const { installation, call } = setup();
  installation.agent = () => undefined;
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Gone', prompt: 'Deploy it', permissionMode: 'ask' }));
  const session = installation.sessionMap.get(created.sessionId as string)!;
  session.ask({ requestId: 'r1', callId: 'c1', title: 'kubectl apply', toolKind: 'execute' });
  await drained();
  assert.deepEqual(value(await call('end-chat', { chatId: created.chatId })), { ended: true });
  context.mock.timers.tick(120_000);
  await drained();
  assert.deepEqual(installation.notified, []);

  const held = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', title: 'Held', prompt: 'Deploy it again', permissionMode: 'ask' }));
  const heldSession = installation.sessionMap.get(held.sessionId as string)!;
  heldSession.ask({ requestId: 'r2', callId: 'c2', title: 'kubectl apply -f prod', toolKind: 'execute' });
  await drained();
  context.mock.timers.tick(60_000);
  await drained();
  assert.deepEqual([...installation.shownNotifications.keys()], ['notification-1']);
  installation.endFailure = { ok: false, unavailable: true, message: 'The Host is busy.' };
  assert.equal((await call('end-chat', { chatId: held.chatId }) as { message: string }).message, 'The Host is busy.');
  await drained();
  assert.equal(installation.shownNotifications.size, 1, 'the request still waits, so the person still hears of it');
  installation.endFailure = null;
  assert.deepEqual(value(await call('end-chat', { chatId: held.chatId })), { ended: true });
  await drained();
  assert.deepEqual([...installation.shownNotifications.keys()], [], 'the request went with the agent');
  context.mock.timers.tick(120_000);
  await drained();
  assert.equal(installation.shownNotifications.size, 0);
});

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const shot = { name: 'shot.png', type: 'image/png', data: Uint8Array.from([137, 80, 78, 71]) };
const notes = { name: 'notes.md', type: 'text/markdown', data: utf8('# Notes\nKeep the tests fast.') };

test('create-chat sends the files attached with its first prompt as the composer sends them, once its agent is open, and the chat\'s record never holds them', async () => {
  const { installation, call } = setup();
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Look at these', attachments: [shot, notes], wait: false }));
  const at = `chats/${created.chatId}`;
  assert.equal((installation.store.peek(at) as ChatRecord).starting?.prompt, 'Look at these', 'the record says the words it starts with, and no file');
  await until(() => (installation.store.peek(at) as ChatRecord).starting === null, 'the start to finish');
  const chat = installation.store.peek(at) as ChatRecord;
  assert.equal(chat.startFailure, null);
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, [[
    { type: 'text', text: 'Look at these' },
    { type: 'image', data: shot.data, mimeType: 'image/png', uri: null },
    { type: 'resource_text', uri: 'attachment:///notes.md', text: '# Notes\nKeep the tests fast.', mimeType: 'text/markdown' },
  ]]);
  const kept = JSON.stringify(installation.store.writes(at));
  assert.ok(!kept.includes('Keep the tests fast') && !kept.includes('"137"') && !kept.includes('shot.png'), `no write of the chat's record held a file: ${kept}`);
});

test('a file the agent does not take starts the chat and sends nothing: the record keeps the words unsent and names the files and kinds refused, never the files', async () => {
  const { installation, call } = setup();
  installation.agentCapabilities = { image: false, audio: false, embeddedContext: false };
  const created = value(await call<CreateChatOutput>('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Look at these', attachments: [shot, notes], wait: false }));
  const at = `chats/${created.chatId}`;
  await until(() => (installation.store.peek(at) as ChatRecord).starting === null, 'the start to finish');
  const chat = installation.store.peek(at) as ChatRecord;
  assert.equal(chat.sessionId, 'session-1', 'the chat runs on its session');
  assert.deepEqual([chat.startFailure, chat.lastPromptAt], [null, null]);
  assert.deepEqual(chat.unsent, { prompt: 'Look at these', refused: ['shot.png'], kinds: ['image'] });
  assert.deepEqual(installation.sessionMap.get('session-1')?.prompts, []);
  assert.ok(!JSON.stringify(installation.store.writes(at)).includes('Keep the tests fast'), 'no write of the record held a file');
});

test('create-chat that waits hears a file its agent does not take named, and leaves no chat and no session running', async () => {
  const { installation, call } = setup();
  installation.agentCapabilities = { image: false, audio: false, embeddedContext: true };
  const refused = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'Look', attachments: [shot, notes] }));
  assert.deepEqual([refused.field, refused.message], ['attachments', 'Claude Code does not take images, so the chat was not started: shot.png.']);
  assert.deepEqual(installation.ended, ['session-1']);
  assert.deepEqual(installation.sessionMap.get('session-1'), undefined);
  assert.deepEqual(value(await call<{ chats: ChatRecord[] }>('list-chats', {})).chats, []);
});

test('create-chat refuses attachments that are not files by field, and a prompt of content parts with them', async () => {
  const { installation, call } = setup();
  for (const attachments of ['shot.png', [{ name: 'a.png', type: 'image/png', data: 'AAAA' }], [{ name: '', type: 'text/plain', data: utf8('x') }], [{ name: 'a', type: 3, data: utf8('x') }]]) {
    assert.equal(failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: 'x', attachments })).field, 'attachments', JSON.stringify(attachments));
  }
  const parts = failureOf(await call('create-chat', { runtimeId: 'claude', workerId: 'w1', prompt: [{ type: 'text', text: 'x' }], attachments: [notes] }));
  assert.deepEqual([parts.field, parts.message], ['attachments', 'Files go with a prompt of words, not of content parts.']);
  assert.equal(installation.createOptions.length, 0);
});

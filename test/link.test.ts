import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ActionContext, DeckPanel, OpenRequest } from '../../application';
import { registration } from '../surface.ts';

const translations = (JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> }).en;

type Answer = { ok: true; value: unknown } | { ok: false; unavailable: true; message: string } | { ok: false; retriable: boolean; message: string };
const opened: Answer = { ok: true, value: { instanceId: 'i-1', targetId: 't-1', created: true } };
const noKeyboard: Answer = { ok: false, unavailable: true, message: 'Chat needs a keyboard, and this Surface has none.' };
const noTarget: Answer = { ok: false, unavailable: true, message: 'This Deck has no Target for Chat to open in.' };

function surface(options: { held?: readonly DeckPanel[]; answers?: Record<string, Answer>; chats?: Record<string, { id: string; title: string; sessionId?: string | null }>; created?: string } = {}) {
  const asked: { panelId: string; request: OpenRequest }[] = [];
  const called: { methodId: string; input: unknown }[] = [];
  const context = {
    translate: (token: string, values: Record<string, string | number> = {}) => (translations[token] ?? token).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)),
    panels: {
      inDeck: async () => ({ ok: true as const, value: options.held ?? [] }),
      open: async (panelId: string, request: OpenRequest) => {
        asked.push({ panelId, request });
        return options.answers?.[panelId] ?? opened;
      },
    },
    store: { getJson: async (key: string) => ({ ok: true as const, value: options.chats?.[key.slice('chats/'.length)] ?? null }) },
    methods: {
      call: async (_applicationId: string, methodId: string, input: unknown) => {
        called.push({ methodId, input });
        return { ok: true as const, value: { chatId: options.created ?? '', sessionId: 'session-1', turn: null } };
      },
    },
  } as unknown as ActionContext;
  const run = (actionId: keyof typeof registration.actions, input: Record<string, unknown> = {}) => registration.actions[actionId].run(context, input);
  return { asked, called, run };
}

const tab = (panelId: string, key: string, values: DeckPanel['values'], targetId = 't-1'): DeckPanel => ({ instanceId: `i-${key}`, panelId, values, front: true, key, title: 'New chat', targetId, targetMode: targetId === '' ? '' : 'multi' });

test('Open chat opens the chat keyed by its id, with the Chat panel\'s values naming the chat and its session, and the chat\'s name for its tab', async () => {
  const { asked, run } = surface({ chats: { c1: { id: 'c1', title: 'Fix the flaky login test', sessionId: 'session-7' }, c2: { id: 'c2', title: 'Ended', sessionId: null } } });
  assert.equal(await run('open-chat', { chat: 'c1' }), undefined);
  assert.equal(await run('open-chat', { chat: 'c2' }), undefined);
  assert.deepEqual(asked, [
    { panelId: 'chat', request: { key: 'c1', values: { chat: 'c1', sessionId: 'session-7', new: false }, title: 'Fix the flaky login test' } },
    { panelId: 'chat', request: { key: 'c2', values: { chat: 'c2', sessionId: '', new: false }, title: 'Ended' } },
  ]);
});

test('a chat whose name is longer than a tab\'s title is opened on a title cut to fit', async () => {
  const { asked, run } = surface({ chats: { c1: { id: 'c1', title: 'x'.repeat(300) } } });
  assert.equal(await run('open-chat', { chat: 'c1' }), undefined);
  assert.equal(asked[0]!.request.title!.length, 120);
});

test('where the Surface cannot show the Chat panel, the compact one opens on the same key', async () => {
  const { asked, run } = surface({ answers: { chat: noKeyboard } });
  assert.equal(await run('open-chat', { chat: 'c1' }), undefined);
  assert.deepEqual(asked.map((each) => [each.panelId, each.request.key]), [['chat', 'c1'], ['chat-compact', 'c1']]);
});

test('where nothing can open, as in a Deck with no Target, the action answers why; a fault is answered without trying the compact panel', async () => {
  const nowhere = surface({ answers: { chat: noTarget, 'chat-compact': noTarget } });
  assert.deepEqual(await nowhere.run('open-chat', { chat: 'c1' }), noTarget);
  const fault: Answer = { ok: false, retriable: true, message: 'The Deck could not be kept.' };
  const failed = surface({ answers: { chat: fault } });
  assert.deepEqual(await failed.run('open-chat', { chat: 'c1' }), fault);
  assert.deepEqual(failed.asked.map((each) => each.panelId), ['chat']);
});

test('New chat opens a form on a fresh id, the one its chat takes, and opens again a form that waits in a Target', async () => {
  const fresh = surface();
  assert.equal(await fresh.run('new-chat'), undefined);
  const request = fresh.asked[0]!.request;
  assert.match(request.key, /^[0-9a-f]{32}$/);
  assert.deepEqual(request, { key: request.key, values: { chat: request.key, sessionId: '', new: true }, title: 'New chat' });
  const again = surface();
  await again.run('new-chat');
  assert.notEqual(again.asked[0]!.request.key, request.key, 'each new chat has an id of its own');

  const waiting = surface({ held: [tab('chat', 'c9', { chat: 'c9', sessionId: '', new: false }), tab('chat', 'f1', { chat: 'f1', sessionId: '', new: true }, ''), tab('chat', 'f2', { chat: 'f2', sessionId: '', new: true })] });
  await waiting.run('new-chat');
  assert.equal(waiting.asked[0]!.request.key, 'f2', 'the form a Target holds, not a chat and not a form outside every Target');
});

test('Start a chat starts it and opens it by the name it was given, and is done where no Deck can open it', async () => {
  const started = surface({ created: 'c2', chats: { c2: { id: 'c2', title: 'Review the pull request' } } });
  assert.equal(await started.run('start-chat', { runtime: 'claude', worker: 'w1', prompt: 'Review the pull request' }), undefined);
  assert.deepEqual(started.called.map((each) => each.methodId), ['create-chat']);
  assert.deepEqual(started.asked.map((each) => [each.panelId, each.request.key, each.request.title]), [['chat', 'c2', 'Review the pull request']]);
  const nowhere = surface({ created: 'c3', answers: { chat: noTarget, 'chat-compact': noTarget } });
  assert.equal(await nowhere.run('start-chat', { runtime: 'claude', worker: 'w1', prompt: 'Review' }), undefined, 'the chat runs, so nothing failed');
});

test('a file opens keyed by its session and path, cut at its start to 200 characters and its tab\'s name to 120, keeping the file\'s name', async () => {
  const { fileOfFields, requestForFile } = await import('../src/link.ts');
  assert.deepEqual(requestForFile({ sessionId: 'session-1', path: 'src/app.ts', line: 12 }), { key: 'session-1:src/app.ts', values: { sessionId: 'session-1', path: 'src/app.ts', line: 12 }, title: 'src/app.ts' });
  const deep = `${'deep/'.repeat(60)}name.ts`;
  const request = requestForFile({ sessionId: 'session-1', path: deep, line: null });
  assert.equal(request.key.length, 200);
  assert.ok(request.key.startsWith('session-1:…') && request.key.endsWith('/name.ts'), request.key);
  assert.equal(request.title?.length, 120);
  assert.ok(request.title?.startsWith('…') && request.title.endsWith('/name.ts'), request.title);
  assert.deepEqual(fileOfFields(request.values ?? {}), { sessionId: 'session-1', path: deep, line: null });
  assert.equal(fileOfFields({ sessionId: 'session-1', path: '' }), null, 'no file named');
  assert.deepEqual(fileOfFields({ sessionId: 'session-1', path: 'a.ts', line: 0 }), { sessionId: 'session-1', path: 'a.ts', line: null }, 'a line below 1 is none');
});

test('on a worker that runs Windows, a file named with its drive and backslashes opens by its path in the directory, whatever the case of its letters', async () => {
  const { placeOf } = await import('../src/link.ts');
  const directory = 'C:\\Users\\Me\\repo';
  assert.deepEqual(placeOf(directory, 'C:\\Users\\Me\\repo\\src\\app.ts:12', null), { path: 'src/app.ts', line: 12, inside: true });
  assert.deepEqual(placeOf(directory, 'c:/users/me/repo/src/app.ts', 3), { path: 'src/app.ts', line: 3, inside: true });
  assert.deepEqual(placeOf(directory, '/C:/Users/Me/repo/src/app.ts', null), { path: 'src/app.ts', line: null, inside: true }, 'as a file: address gives it');
  assert.deepEqual(placeOf(directory, 'src\\app.ts', null), { path: 'src/app.ts', line: null, inside: true });
  assert.deepEqual(placeOf(directory, 'D:\\notes.md:2', null), { path: 'D:\\notes.md', line: 2, inside: false });
  assert.deepEqual(placeOf('\\\\server\\share\\repo', '\\\\Server\\share\\repo\\a.ts', null), { path: 'a.ts', line: null, inside: true });
  assert.deepEqual(placeOf('/repo', 'odd\\name.ts', null), { path: 'odd\\name.ts', line: null, inside: true }, 'elsewhere a backslash is part of a name');
});

test('a path the agent named is placed in the directory the session works in, and a line at its end is read as one', async () => {
  const { placeOf } = await import('../src/link.ts');
  assert.deepEqual(placeOf('/repo', '/repository/a.ts', null), { path: '/repository/a.ts', line: null, inside: false }, 'a directory whose name only begins alike');
  assert.deepEqual(placeOf('/repo', '../other/a.ts:5', null), { path: '/other/a.ts', line: 5, inside: false }, 'a relative path that leaves the directory is named whole');
  assert.deepEqual(placeOf('/repo/', '/repo//src/./a.ts:0', null), { path: 'src/a.ts', line: null, inside: true }, 'a line below 1 is none');
  assert.deepEqual(placeOf('/repo', 'a.ts:5', 9), { path: 'a.ts', line: 9, inside: true }, 'the line named beside the path is taken before the one at its end');
  assert.deepEqual(placeOf('/', '/etc/hosts', null), { path: 'etc/hosts', line: null, inside: true });
  assert.deepEqual(placeOf('/repo', '/repo', null), { path: '.', line: null, inside: true }, 'the directory itself');
  assert.deepEqual(placeOf('', '/repo/a.ts:2', null), { path: '/repo/a.ts', line: 2, inside: true }, 'a directory not known yet leaves the path to Frontier');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ActionContext } from '../../application';
import { registration as host } from '../host.ts';
import { registration as surface } from '../surface.ts';
import type { ChatRecord } from '../src/shared.ts';
import { FakeInstallation } from './fake-installation.ts';

const translations = (JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> }).en;

// An action's context, on a Deck whose Target opens whatever is asked of it.
function setup() {
  const installation = new FakeInstallation();
  installation.host = host;
  installation.workers.push({ id: 'w1', title: 'Laptop', connected: true });
  installation.addRuntime('claude', 'Claude Code', ['w1']);
  const opened: { panelId: string; key: string; title?: string }[] = [];
  const context = installation.context(translations, {
    panels: { open: async (panelId: string, request: { key: string; title?: string }) => { opened.push({ panelId, key: request.key, title: request.title }); return { ok: true, value: { instanceId: 'instance-1', targetId: 'target-1', created: true } }; } },
  }) as unknown as ActionContext;
  return { installation, context, opened };
}

// A chat, and its session, recorded as Chat records them.
async function chat(installation: FakeInstallation, context: ActionContext, title: string): Promise<{ chatId: string; sessionId: string }> {
  const created = await context.methods.call<{ chatId: string; sessionId: string }>('github.com/frontierengineer/application-chat', 'create-chat', { runtimeId: 'claude', workerId: 'w1', title, permissionMode: 'ask' });
  assert.ok(created.ok);
  assert.equal((installation.store.peek(`chats/${created.value.chatId}`) as ChatRecord).title, title);
  return created.value;
}

test('open-approval opens the chat whose agent has waited longest for approval, and says so where none waits', async () => {
  const { installation, context, opened } = setup();
  const run = (surface.actions['open-approval'] as { run: (context: ActionContext, input: Record<string, unknown>) => Promise<unknown> }).run;
  const first = await chat(installation, context, 'Recent');
  const second = await chat(installation, context, 'Oldest');
  await chat(installation, context, 'Quiet');
  const now = Date.now();
  installation.sessionMap.get(first.sessionId)!.ask({ requestId: 'r1', callId: 'c1', title: 'npm test', askedAt: now - 30_000 });
  installation.sessionMap.get(second.sessionId)!.ask({ requestId: 'r2', callId: 'c2', title: 'git push', askedAt: now - 90_000 });
  installation.sessionMap.get(second.sessionId)!.ask({ requestId: 'r3', callId: 'c3', title: 'git tag', askedAt: now - 10_000 });
  assert.equal(await run(context, {}), undefined);
  assert.deepEqual(opened, [{ panelId: 'chat', key: second.chatId, title: 'Oldest' }]);

  installation.sessionMap.get(second.sessionId)!.settle('r2', 'answered', 'allow');
  installation.sessionMap.get(second.sessionId)!.settle('r3', 'answered', 'allow');
  assert.equal(await run(context, {}), undefined);
  assert.deepEqual(opened.at(-1), { panelId: 'chat', key: first.chatId, title: 'Recent' });

  installation.sessionMap.get(first.sessionId)!.settle('r1', 'canceled');
  assert.deepEqual(await run(context, {}), { ok: false, retriable: false, message: translations['action.no_approval'] });
  assert.equal(opened.length, 2, 'nothing more opened');
});

test('an action missing what it works on says what is missing, and nothing of what to do', () => {
  assert.deepEqual(
    ['chat', 'prompt', 'runtime', 'worker'].map((key) => translations[`action.${key}_required`]),
    ['No chat is chosen.', 'No prompt is written.', 'No runtime is chosen.', 'No worker is chosen.'],
  );
});

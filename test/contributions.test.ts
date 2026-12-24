import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Contributions } from '../../application';

const root = new URL('..', import.meta.url).pathname;
const contributions = JSON.parse(readFileSync(join(root, 'contributions.json'), 'utf8')) as Contributions;
const translations = JSON.parse(readFileSync(join(root, 'translations.json'), 'utf8')) as Record<string, Record<string, string>>;

async function bundle(name: string): Promise<Record<string, unknown> | null> {
  for (const extension of ['ts', 'tsx']) {
    const path = join(root, `${name}.${extension}`);
    if (existsSync(path)) return ((await import(path)) as { registration: Record<string, unknown> }).registration;
  }
  return null;
}

function keys(value: unknown): string[] {
  return value && typeof value === 'object' ? Object.keys(value).sort() : [];
}

function ids(list: readonly { id: string }[] | undefined): string[] {
  return (list ?? []).map((item) => item.id).sort();
}

test('the id, title and color are what the interface allows', () => {
  assert.match(contributions.id, /^[A-Za-z0-9._/-]{1,200}$/);
  assert.ok(contributions.id.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'));
  assert.match(contributions.color, /^#[0-9a-fA-F]{6}$/);
  assert.ok(contributions.title.length > 0);
});

test('each panel has a title and an icon of its own, so a person tells them apart where they pick one', () => {
  const panels = contributions.surface?.panels ?? [];
  const titles = panels.map((panel) => panel.title.trim().toLowerCase());
  assert.equal(new Set(titles).size, titles.length, `panel titles repeat: ${titles.join(', ')}`);
  const icons = panels.map((panel) => JSON.stringify(panel.icon ?? []));
  assert.equal(new Set(icons).size, icons.length, 'two panels share an icon');
  assert.deepEqual(panels.map((panel) => panel.title), ['Chats', 'Chat', 'Compact chat', 'File']);
});

test('a panel that opens in a target lists nothing in its opens, as Frontier refuses a target to any that does', () => {
  const panels = (contributions.surface?.panels ?? []) as readonly { id: string; opens?: readonly string[] }[];
  assert.deepEqual(panels.filter((panel) => (panel.opens ?? []).length > 0).map((panel) => panel.id), ['chats']);
});

test('Chat depends on no Application: the runtimes it offers are whichever the installation has', () => {
  assert.equal(contributions.dependencies, undefined);
});

test('every bundle implements exactly what the contributions declare', async () => {
  const surface = await bundle('surface');
  const host = await bundle('host');
  const worker = await bundle('worker');
  const declaredSurface = contributions.surface ?? {};
  const declaredHost = contributions.host ?? {};
  const declaredWorker = contributions.worker ?? {};
  assert.equal('configuration' in declaredSurface, !!surface && 'configuration' in surface, 'surface configuration');
  assert.deepEqual(keys(surface?.panels), ids(declaredSurface.panels), 'surface panels');
  for (const panel of declaredSurface.panels ?? []) {
    assert.ok(Number.isInteger(panel.minWidth) && panel.minWidth >= 1, `panel ${panel.id} minWidth`);
    assert.ok(Number.isInteger(panel.minHeight) && panel.minHeight >= 1, `panel ${panel.id} minHeight`);
    for (const input of panel.inputs ?? []) assert.ok(['pointer', 'touch', 'keyboard'].includes(input), `panel ${panel.id} input ${input}`);
  }
  assert.deepEqual(keys(surface?.actions), ids(declaredSurface.actions), 'surface actions');
  assert.deepEqual(keys(surface?.optionSources), ids(declaredSurface.optionSources), 'surface option sources');
  assert.deepEqual(keys(surface?.modals), ids(declaredSurface.modals), 'surface modals');
  for (const singular of ['notifier', 'setupCheck'] as const) {
    assert.equal(singular in declaredHost, !!host && singular in host, `host ${singular}`);
  }
  assert.deepEqual(keys(host?.methods), ids(declaredHost.methods), 'host methods');
  for (const singular of ['runtime', 'daemon'] as const) {
    assert.equal(singular in declaredWorker, !!worker && singular in worker, `worker ${singular}`);
  }
  assert.deepEqual(keys(worker?.workloads), ids(declaredWorker.workloads), 'worker workloads');
  const actionIds = new Set(ids(declaredSurface.actions));
  for (const binding of declaredSurface.keybindings ?? []) assert.ok(actionIds.has(binding.actionId), `key binding ${binding.chord}`);
  for (const badge of declaredSurface.badges ?? []) assert.ok(actionIds.has(badge.actionId), `badge ${badge.id}`);
});

function sources(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry === 'test' || entry.startsWith('.')) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (/\.(ts|tsx)$/.test(entry)) found.push(path);
  }
  return found;
}

test('every language has every token, and every token the code uses is there', () => {
  const english = translations.en;
  assert.ok(english, 'translations.json has English');
  const tokens = new Set(Object.keys(english));
  const { en: _english, ...others } = translations;
  const contributed = (table: object): string[] => Object.keys(table).filter((token) => token.startsWith('contributions.')).sort();
  const names = contributed(Object.values(others)[0] ?? {});
  for (const [language, table] of Object.entries(others)) {
    assert.deepEqual(Object.keys(table).sort(), [...tokens, ...names].sort(), `tokens of ${language}`);
  }
  const used = new Set<string>();
  for (const path of sources(root)) {
    const code = readFileSync(path, 'utf8');
    for (const match of code.matchAll(/\b(?:t|translate|tr)\(\s*'([a-z0-9_.]+)'/g)) used.add(match[1]!);
    for (const match of code.matchAll(/\btext\(\s*\w+,\s*'([a-z0-9_.]+)'/g)) used.add(match[1]!);
  }
  for (const token of used) assert.ok(tokens.has(token), `token ${token} is in translations.json`);
});

test('every description ends as a sentence, as Frontier says its own words after one, such as a badge\'s state in the dock', () => {
  const surface = contributions.surface ?? {};
  const described = [...(surface.panels ?? []), ...(surface.actions ?? []), ...(surface.badges ?? []), ...(surface.deckPresets ?? [])];
  for (const entry of described) assert.match(entry.description ?? '.', /[.?!]$/, `${entry.id}'s description ends as a sentence`);
});

test('Chat offers a badge for the dock that counts the chats waiting for approval, and opens the one that waited longest', () => {
  const chatIcon = contributions.surface?.panels?.find((panel) => panel.id === 'chat')?.icon;
  assert.deepEqual(contributions.surface?.badges, [{ id: 'approvals', title: 'Approvals', icon: chatIcon, description: 'Chats whose agent waits for your approval.', actionId: 'open-approval' }]);
  const action = contributions.surface?.actions?.find((entry) => entry.id === 'open-approval');
  assert.ok(action && action.title.length > 0 && action.description.length > 0, 'the badge\'s action is declared');
  assert.equal(action?.input, undefined, 'it asks nothing, as a press of the badge gives nothing');
});

test('every permission mode a runtime may offer has its words, and the words the transcript draws are there', () => {
  const english = translations.en!;
  for (const mode of ['ask', 'auto', 'allow']) {
    assert.ok(english[`permission.${mode}`], `permission.${mode}`);
    assert.ok(english[`permission.${mode}_description`], `permission.${mode}_description`);
  }
  assert.deepEqual([english['permission.ask'], english['permission.auto'], english['permission.allow']], ['Ask for approval', 'Auto', 'Allow everything']);
  assert.deepEqual([english['transcript.permission'], english['transcript.permission_command'], english['transcript.waiting_approval']], ['Allow this action?', 'Run this command?', 'Waiting for your approval…']);
  assert.ok(english['transcript.info_permission']);
});

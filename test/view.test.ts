import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const frontier = process.env.FRONTIER_REPO || join(root, '..', '..', 'frontier');
const playwrightEntry = join(frontier, 'node_modules', 'playwright', 'index.mjs');
const esbuildEntry = join(frontier, 'node_modules', 'esbuild', 'lib', 'main.js');
const shots = process.env.CHAT_SCREENSHOTS ?? '';
const designSystemEntry = join(frontier, 'modules', 'typescript', 'design_system', 'provider.ts');
const available = existsSync(playwrightEntry) && existsSync(esbuildEntry) && existsSync(designSystemEntry);

type Page = {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string; type?: string }): Promise<unknown>;
  waitForFunction(code: string): Promise<unknown>;
  evaluate<T>(code: string | ((...args: never[]) => T), ...args: unknown[]): Promise<T>;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): Locator;
  getByLabel(text: string | RegExp, options?: Record<string, unknown>): Locator;
  locator(selector: string, options?: { hasText?: string; has?: Locator }): Locator;
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  close(): Promise<void>;
};
type Locator = {
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  inputValue(): Promise<string>;
  allTextContents(): Promise<string[]>;
  evaluateAll<T>(code: (elements: Element[]) => T): Promise<T>;
  evaluate<T>(code: (element: Element) => T): Promise<T>;
  filter(options: { has: Locator }): Locator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): Locator;
  isVisible(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  selectOption(value: string | { label: string }): Promise<unknown>;
  setInputFiles(files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<void>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  count(): Promise<number>;
  check(): Promise<void>;
};

let browser: { newPage(options?: Record<string, unknown>): Promise<Page>; close(): Promise<void> } | null = null;
let bundle = '';
let designSystem = '';
// Frontier's one check of a view: every control shown that says nothing in data-info, by name.
let undescribed = '';

before(async () => {
  assert.ok(available, `the browser tests need Playwright, esbuild and the Design System from a Frontier checkout at ${frontier}; set FRONTIER_REPO`);
  const { buildSync } = (await import(esbuildEntry)) as { buildSync: (options: Record<string, unknown>) => { outputFiles: { text: string }[] } };
  bundle = buildSync({ entryPoints: [join(root, 'test', 'view', 'page.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, absWorkingDir: root }).outputFiles[0]!.text;
  // The view frame's Design System, as Frontier gives it: its stylesheet and its Behaviors, from the checkout.
  designSystem = buildSync({
    stdin: { contents: `import { designSystemProvider } from ${JSON.stringify(designSystemEntry)};\nconst system = await designSystemProvider.provide({});\nconst style = document.createElement('style');\nstyle.textContent = system.stylesheet;\ndocument.head.append(style);\nsystem.installBehaviors(window);`, resolveDir: frontier, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', write: false, absWorkingDir: frontier,
  }).outputFiles[0]!.text;
  const { undescribedIn } = (await import(join(frontier, 'scripts', 'tools', 'ui', 'undescribed.ts'))) as { undescribedIn: (root: unknown) => string[] };
  undescribed = `(${undescribedIn.toString()})(document)`;
  const { chromium } = (await import(playwrightEntry)) as { chromium: { launch(): Promise<typeof browser> } };
  browser = await chromium.launch();
  if (shots) mkdirSync(shots, { recursive: true });
});

after(async () => {
  await browser?.close();
});

type Tab = { panelId: string; key: string; title: string; front: boolean };
type Opened = { panelId: string; key: string; values: Record<string, unknown> | null; title: string; answer: { ok: boolean; unavailable?: boolean; value?: { created: boolean } } };

// A deck is Chat's preset, the Chats panel beside a Target that starts empty; unless `start` is false, New chat is
// pressed in Chats, so the Target holds a new chat's form as its first tab.
async function open(layout: 'deck' | 'deck-single' | 'deck-touch' | 'compact' | 'phone' | 'file', size = { width: 1180, height: 760 }, setup = '', start = true): Promise<Page> {
  const page = await browser!.newPage({ viewport: size, colorScheme: 'light' });
  await page.setContent('<!doctype html><html data-mode="light"><head><meta charset="utf-8"></head><body></body></html>');
  await page.addScriptTag({ content: designSystem, type: 'module' });
  await page.waitForFunction('customElements.get("frontier-split") !== undefined');
  await page.addScriptTag({ content: bundle });
  if (setup) await page.evaluate(setup);
  await page.evaluate(`window.mountView(${JSON.stringify(layout)})`);
  if (start && layout.startsWith('deck')) {
    await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
    await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  }
  return page;
}

// What a person speaks to Chat, from its first sound to its settled words.
const speak = (page: Page, utteranceId: string, text: string) => page.evaluate(`window.speech.hear({ kind: 'speech-started', atMs: 0 }, ${JSON.stringify({ kind: 'final', utteranceId, text, startMs: 0, endMs: 900, words: null })})`);
const replaysOf = (page: Page, sessionId: string) => page.evaluate<number>(`window.installation.sessionMap.get(${JSON.stringify(sessionId)}).replays`);
const replayedAfter = (page: Page, sessionId: string, before: number) => eventually(async () => (await replaysOf(page, sessionId)) > before, 'the conversation to load again once the turn ended');
const promptsDrawn = (page: Page) => page.locator('frontier-transcript [data-part="user"] p').allTextContents();
// Each prompt a session was sent, its parts' texts.
const promptsSent = (page: Page, sessionId: string) => page.evaluate<string[][]>(`window.installation.sessionMap.get(${JSON.stringify(sessionId)}).prompts.map((prompt) => typeof prompt === 'string' ? [prompt] : prompt.map((part) => part.text))`);

const tabs = (page: Page) => page.evaluate<Tab[]>('window.deck.tabs()');
interface Toasted { text: string; tone: string; priority?: string }
// The one toast asked for since they were last read, with no notice in the chat telling it too.
async function toasted(page: Page): Promise<Toasted> {
  await eventually(async () => (await page.evaluate<number>('window.toasts.length')) > 0, 'a toast');
  const [toast, ...more] = await page.evaluate<Toasted[]>('window.toasts.splice(0)');
  assert.deepEqual(more, [], 'one act asks for one toast');
  assert.equal(await page.locator('.notices [role="alert"]').count(), 0, 'what did not come of an act is not said in the chat');
  return toast!;
}
const openedIn = (page: Page) => page.evaluate<Opened[]>('window.deck.opened');
const chatInstanceValues = (page: Page) => page.evaluate<Record<string, unknown>>("window.deck.instances.find((instance) => instance.panelId === 'chat').values");
const chatIdOf = (page: Page, title: string) => page.evaluate<string>(`(async () => { for (const key of (await window.installation.store.list('chats/')).value) { const chat = (await window.installation.store.getJson(key)).value; if (chat.title === ${JSON.stringify(title)}) return chat.id; } return ''; })()`);

// Starts a chat from the new chat's form in front, and lets its agent answer.
async function startChat(page: Page, prompt: string): Promise<void> {
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill(prompt);
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]', { hasText: prompt }).waitFor();
  await page.evaluate("window.stream('Done.')");
  await page.evaluate('window.finish()');
}

// Where a new chat runs and which agent, as its form shows them under the prompt: each picker's label and what it shows.
const pickersOf = (page: Page) => page.locator('frontier-session-start [data-part="pickers"] > [data-part="field"]').evaluateAll((fields) => fields.map((field) => {
  const label = field.querySelector('label')?.textContent ?? '';
  const typed = field.querySelector('frontier-combobox input') as HTMLInputElement | null;
  const select = field.querySelector('select');
  const input = field.querySelector('input') as HTMLInputElement | null;
  return `${label}: ${typed ? typed.value : select ? select.selectedOptions[0]?.textContent ?? '' : input?.value ?? ''}`;
}));
const optionsOf = (page: Page, name: string) => page.locator(`select[name="${name}"] option`).evaluateAll((list) => list.map((option) => `${option.textContent}${(option as HTMLOptionElement).disabled ? ' (disabled)' : ''}`));

// Chooses a project in the new chat's form, or none, as a person types its name in the Project picker.
async function chooseProject(page: Page, name: string): Promise<void> {
  const picker = page.getByRole('combobox', { name: 'Project' });
  await picker.click();
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  await eventually(async () => (await picker.inputValue()) === name, `the project ${name} to be chosen`);
}

// Every control the view shows says what it does in data-info, for the Surface's info bar.
async function said(page: Page, state: string): Promise<void> {
  assert.deepEqual(await page.evaluate<string[]>(undescribed), [], `${state}: each control shown that says nothing in data-info`);
}

// Each empty view shown, its parts in order: an icon, its heading and the act that fills it, by their words.
const emptyViews = (page: Page) => page.locator('frontier-empty:visible').evaluateAll((views) => views.map((view) => [...view.children]
  .map((part) => (part.localName === 'svg' ? 'icon' : `${part.localName} ${part.textContent?.trim() ?? ''}`))));

async function shot(page: Page, name: string): Promise<void> {
  await said(page, name);
  if (!shots) return;
  await page.screenshot({ path: join(shots, `${name}.png`) });
  // The same in dark, once its colours have settled, for a person to look at both.
  await page.evaluate("document.documentElement.dataset.mode = 'dark'");
  await new Promise((resolve) => setTimeout(resolve, 250));
  await page.screenshot({ path: join(shots, `${name}-dark.png`) });
  await page.evaluate("document.documentElement.dataset.mode = 'light'");
}

async function eventually(check: () => Promise<boolean>, what: string, attempts = 50): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('a first chat starts from one prompt, streams its turn, queues, cancels, switches mode and model, attaches, ends and resumes', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).length === 5, 'the pickers');
  assert.deepEqual(await pickersOf(page), ['Worker: Laptop', 'Project: No project', 'Runtime: Claude Code · ready', "Model: Agent's default", 'Permissions: Allow everything'], 'where it runs, which agent and how far it acts without asking show under the prompt, the worker first, with nothing to open');
  assert.equal(await page.locator('frontier-session-start [data-part="readiness"]').textContent(), 'ReadyClaude Code is ready on Laptop.', 'the runtime is known to be ready before the prompt is sent');
  const newChat = page.locator('.list-pane').getByRole('button', { name: 'New chat' });
  assert.deepEqual([await newChat.getAttribute('title'), await newChat.getAttribute('aria-description')], [null, 'Opens a new chat\'s form, where a prompt starts a chat with an agent; Alt+N opens it too.'], 'what New chat does is its info, said to assistive technology too, with no hover text beside it');
  assert.equal(await page.getByLabel('Prompt', { exact: true }).getAttribute('aria-description'), 'What the agent is asked first; Enter starts the chat and Shift+Enter adds a line.', 'the prompt\'s keys are said to assistive technology');
  await shot(page, 'deck-new-chat');
  await page.getByRole('button', { name: 'Start chat' }).click();
  assert.equal(await page.locator('.new-chat .message[role="alert"]').textContent(), 'A chat needs a prompt or a file to start.', 'what is missing, and nothing of what to do');

  await page.getByLabel('Prompt', { exact: true }).fill('Fix the flaky login test');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  assert.equal(await page.locator('[data-part="user"]').first().textContent(), 'Fix the flaky login test', 'the first prompt shows at once, while the agent cannot yet replay');
  const composer = page.locator('.composer textarea');
  assert.deepEqual([await composer.getAttribute('placeholder'), await composer.getAttribute('aria-description')], ['Ask the agent', 'What the agent is sent next; Enter sends it and Shift+Enter adds a line.'], 'the composer asks, and its keys are said to assistive technology and in its info, not in the field');
  const created = await page.evaluate<{ method: string; input: Record<string, unknown> }[]>('window.installation.calls');
  assert.equal(created[0]?.method, 'create-chat');
  assert.equal(created[0]?.input.runtimeId, 'github.com/frontierengineer/application-claude-code');
  assert.equal(created[0]?.input.workerId, 'w1');
  assert.equal(await page.locator('.list-pane [data-part="row"] [data-part="title"]').first().textContent(), 'Fix the flaky login test');
  await eventually(async () => ((await page.locator('.composer .status').textContent()) ?? '').startsWith('Running'), 'the running clock');
  assert.equal(await page.locator('.list-pane frontier-list frontier-badge').first().textContent(), 'Running');

  await page.evaluate("window.stream('The login test raced the redirect. I made it **wait** for the home page before it checks the user.')");
  await page.getByText('raced the redirect', { exact: false }).waitFor();
  assert.equal(await page.locator('frontier-transcript [data-part="tool"]').count(), 2, 'each tool call is a card of the Design System\'s transcript');
  assert.deepEqual(await page.locator('[data-part="tool"]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-kind'))), ['read', 'edit']);
  await page.getByText('Wait for navigation').waitFor();
  assert.equal(await page.locator('[data-part="plan"]').count(), 1);
  await page.locator('[data-part="tool"][data-kind="edit"] [data-part="diff-line"][data-sign="add"]').first().waitFor();
  assert.equal(await page.locator('[data-part="thought"]').count(), 1, 'the thought is a disclosure');
  assert.deepEqual(await page.locator('frontier-transcript button, frontier-transcript summary, frontier-transcript a[href]').evaluateAll((controls) => controls.filter((control) => (control.getAttribute('data-info') ?? '') === '' || (control.getAttribute('data-info-title') ?? '') === '').map((control) => control.outerHTML.slice(0, 80))), [], 'each control in the transcript says its own info, not the conversation\'s');
  assert.deepEqual([await page.locator('[data-part="tool"][data-kind="edit"] summary').first().getAttribute('data-info-title'), await page.locator('[data-part="tool"][data-kind="edit"] summary').first().getAttribute('data-info')], ['Edit', 'A tool the agent used and how it went; press it to show or hide what it did.']);
  assert.equal(await page.locator('[data-part="thought"] summary').getAttribute('data-info'), 'What the agent thought before it answered; press it to show or hide it.');
  await shot(page, 'deck-streaming');

  await page.getByLabel('Prompt', { exact: true }).fill('Also run the whole suite');
  assert.equal(await page.getByRole('button', { name: 'Queue' }).isVisible(), true);
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.getByText('Prompt queued').waitFor();
  await said(page, 'a prompt queued');
  await page.evaluate('window.finish()');
  await page.getByText('Also run the whole suite').waitFor();
  assert.equal(await page.getByText('Only the live conversation shows').count(), 0, 'history asked for during a turn is asked for again, not taken as no replay');
  await eventually(async () => (await page.locator('[data-part="user"]', { hasText: 'Fix the flaky login test' }).count()) === 1 && (await page.locator('[data-part="user"]').count()) === 2, 'the shown prompt to give way to the transcript\'s own turn, once');
  await eventually(async () => !(await page.getByText('Prompt queued').isVisible()), 'the queued prompt to start');
  await eventually(async () => ((await page.locator('.composer .status').textContent()) ?? '').startsWith('Running'), 'the second turn to run');

  const composerTop = () => page.evaluate<number>("document.querySelector('.composer').getBoundingClientRect().top");
  const runningTop = await composerTop();
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.getByText('Canceled. What the agent did so far is kept.').first().waitFor();
  assert.equal(await composerTop(), runningTop, 'the composer stays put as a turn ends: nothing under it comes and goes');

  assert.equal(await page.getByLabel('Mode', { exact: true }).inputValue(), 'default', 'the mode in use is chosen');
  await page.getByLabel('Mode', { exact: true }).selectOption('plan');
  await eventually(async () => ((await page.locator('frontier-transcript [data-part="mode"]').textContent()) ?? '').includes('Plan'), 'the transcript to name the mode in use');
  const model = page.getByRole('combobox', { name: 'Model' });
  assert.equal(await model.inputValue(), "Agent's default");
  await model.click();
  await page.keyboard.type('deepseek flash');
  assert.deepEqual(await page.locator('.composer frontier-combobox [role="option"]:not([hidden])').allTextContents(), ['V4 Flash', 'V4 Flash, thinking'], 'typing "deepseek flash" shows every DeepSeek Flash model and nothing else');
  await shot(page, 'deck-model-search');
  await page.keyboard.press('Escape');
  await model.click();
  await page.keyboard.type('opus');
  await page.keyboard.press('Enter');
  await eventually(async () => (await page.evaluate<string | null>("window.installation.sessionMap.get('session-1')?.modelState?.modelId ?? null")) === 'opus', 'the model change');
  await eventually(async () => (await page.getByRole('combobox', { name: 'Model' }).inputValue()) === 'Opus 5.5', 'the picker to show the model picked');
  await page.getByLabel('Effort', { exact: true }).selectOption('high');
  await eventually(async () => (await page.evaluate<string | null>("window.installation.sessionMap.get('session-1')?.modelState?.settings?.effort ?? null")) === 'high', 'the setting change');

  await page.locator('input[type="file"]').setInputFiles([{ name: 'screen.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) }]);
  await page.getByText('screen.png', { exact: false }).waitFor();
  await said(page, 'a file attached');
  await page.getByLabel('Prompt', { exact: true }).fill('Does this look right?');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await eventually(async () => (await page.evaluate<number>("window.installation.sessionMap.get('session-1').prompts.length")) === 3, 'the prompt with an image');
  const kinds = await page.evaluate<string[]>("window.installation.sessionMap.get('session-1').prompts[2].map((part) => part.type)");
  assert.deepEqual(kinds, ['text', 'image']);
  await page.locator('[data-part="user"] img').first().waitFor();

  await page.evaluate('window.finish()');
  await page.getByRole('button', { name: 'More' }).click();
  await said(page, 'the More menu open');
  await page.getByRole('menuitem', { name: 'End', exact: true }).click();
  await page.getByText('Its agent is stopped, and its files stay where it worked.', { exact: false }).waitFor();
  assert.deepEqual(await page.locator('.notices [role="status"] p').allTextContents(), ['EndedIts agent is stopped, and its files stay where it worked.'], 'that it is ended, and nothing of what to do about it');
  await eventually(async () => (await chatInstanceValues(page)).sessionId === '', 'the tab to name no session once its chat\'s is ended');
  assert.equal(await page.locator('.list-pane frontier-list frontier-badge').first().textContent(), 'Ended');
  await page.getByLabel('Prompt', { exact: true }).fill('Carry on where you stopped');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await eventually(async () => (await page.locator('.list-pane frontier-list frontier-badge').first().textContent()) === 'Running', 'the chat to resume');
  const resumedSession = await page.evaluate<string>("(async () => { for (const key of (await window.installation.store.list('chats/')).value) { const chat = (await window.installation.store.getJson(key)).value; if (chat.title === 'Fix the flaky login test') return chat.sessionId; } return ''; })()");
  assert.notEqual(resumedSession, 'session-1', 'the chat resumed on a session of its own');
  await eventually(async () => (await chatInstanceValues(page)).sessionId === resumedSession, 'the tab to name the session its chat resumed on');
  const options = await page.evaluate<{ agentSessionId?: string }[]>('window.installation.createOptions');
  assert.equal(options[1]?.agentSessionId, 'agent-session-1');
  await page.evaluate("window.stream('Resumed, and the suite passes.')");
  await page.evaluate('window.finish()');
  await page.getByText('Resumed, and the suite passes.').waitFor();
  await shot(page, 'deck-resumed');
  await page.close();
});

test('the new chat form shows where it runs and which agent under the prompt, the worker first; an offline worker cannot be chosen; a runtime not ready says why and where it is ready, and moves there', {}, async () => {
  const page = await open('deck', undefined, "window.installation.workers.push({ id: 'w3', title: 'Travel laptop', connected: false })");
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).length === 5, 'the pickers');
  assert.deepEqual(await optionsOf(page, 'worker'), ['Laptop', 'Build server', 'Travel laptop (offline) (disabled)'], 'an offline worker is shown, and cannot be chosen');
  const places = await page.locator('frontier-session-start [data-part="pickers"] > [data-part="field"]').evaluateAll((fields) => fields.map((field) => { const box = field.getBoundingClientRect(); return { top: Math.round(box.top), left: Math.round(box.left), width: Math.round(box.width) }; }));
  assert.equal(new Set(places.slice(0, 4).map((place) => place.top)).size, 1, `where it runs and which agent sit on one line: ${JSON.stringify(places)}`);
  assert.ok(places[4]!.top > places[0]!.top && places[4]!.left === places[0]!.left && places[4]!.width < places[0]!.width * 1.1, `Permissions starts the next line, under the worker, a picker's width rather than across the line: ${JSON.stringify(places)}`);
  await page.getByLabel('Worker', { exact: true }).selectOption('w2');
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-opencode');
  await page.getByText('OpenCode is not ready on Build server: OpenCode is not installed on this worker yet. It is installed automatically. OpenCode is ready on Laptop.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Start chat' }).isDisabled(), true);
  assert.equal(await page.getByText('This worker has no project', { exact: false }).isVisible(), false, 'no line of its own says the worker has no project');
  assert.equal(await page.getByRole('button', { name: 'About projects' }).getAttribute('title'), 'This worker has no project, so the chat works in a folder of its own.', 'it is behind a question mark, shown on hover, saying what is and nothing of what to do');
  assert.deepEqual(await optionsOf(page, 'project'), ['No project'], 'a worker with no project offers none');
  await said(page, 'a runtime not ready');
  await shot(page, 'deck-not-ready');
  await page.getByRole('button', { name: 'Use Laptop' }).click();
  await eventually(async () => (await page.getByLabel('Worker', { exact: true }).inputValue()) === 'w1', 'the chat to move to the worker where the runtime is ready');
  assert.equal(await page.getByLabel('Runtime', { exact: true }).inputValue(), 'github.com/frontierengineer/application-opencode', 'the runtime stays');
  assert.equal(await page.locator('frontier-session-start [data-part="readiness"]').textContent(), 'ReadyOpenCode is ready on Laptop.');
  assert.equal(await page.getByRole('button', { name: 'Start chat' }).isDisabled(), false);
  await page.close();
});

const claudeCode = 'github.com/frontierengineer/application-claude-code';
const openCode = 'github.com/frontierengineer/application-opencode';
const confinedOption = `window.installation.runtimes.find((runtime) => runtime.id === '${openCode}').options = [{ type: 'boolean', key: 'confined', label: 'Confined to its directory', description: 'The agent reads only files in the directory it runs in.', default: false }, { type: 'text', key: 'frontierTools', label: 'Frontier tools' }]`;

test("the new chat form's choices are Frontier's session start, as in every form that starts a session, and a runtime's own options are chosen in it and start the chat", {}, async () => {
  const page = await open('deck', undefined, confinedOption);
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).length === 5, 'the pickers');
  const names = (selector: string) => page.locator(selector).evaluateAll((controls) => controls.map((control) => control.getAttribute('name')));
  assert.deepEqual(await names('.new-chat form frontier-session-start select'), ['worker', 'project', 'runtime', 'model', 'permissionMode'], 'where it runs, which agent and how far it acts alone are drawn by the Design System');
  assert.deepEqual(await names('.new-chat form select'), ['worker', 'project', 'runtime', 'model', 'permissionMode', 'agentDefinition'], "the form's own choice is the agent definition alone");
  await page.getByLabel('Runtime', { exact: true }).selectOption(openCode);
  await eventually(async () => (await pickersOf(page)).length === 7, "the runtime's own options");
  assert.deepEqual((await pickersOf(page)).slice(4, 6), ['Confined to its directory: on', 'Frontier tools: ']);
  assert.equal(await page.getByRole('button', { name: 'About Confined to its directory' }).getAttribute('title'), 'The agent reads only files in the directory it runs in.');
  await page.getByLabel('Confined to its directory', { exact: true }).check();
  await shot(page, 'deck-new-chat-runtime-options');
  await startChat(page, 'Read the notes');
  const calls = await page.evaluate<{ method: string; input: Record<string, unknown> }[]>('window.installation.calls');
  assert.deepEqual(calls.find((call) => call.method === 'create-chat')?.input.runtimeOptions, { confined: true }, 'only what the person set goes with the chat');
  assert.deepEqual(await page.evaluate("window.installation.createOptions[0].runtimeOptions"), { confined: true }, 'and its session starts with it');
  await page.close();
});
const signedOut = `Object.assign(window.installation.runtimes[0].reports.w2, { ready: false, signedIn: false, reason: 'Not signed in on this Worker.' })`;

test('a runtime not signed in on the worker chosen is signed in from the form, which keeps the prompt and every choice', {}, async () => {
  const page = await open('deck', undefined, signedOut);
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Fix the login page');
  await page.getByLabel('Worker', { exact: true }).selectOption('w2');
  await page.locator('[data-part="readiness"][data-tone="warning"]').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Start chat' }).isDisabled(), true);
  await said(page, 'a runtime not signed in');
  await shot(page, 'deck-not-signed-in');
  await page.evaluate('window.modalAnswers.push(false)');
  await page.locator('[data-part="sign-in"]').click();
  await eventually(async () => (await page.evaluate<unknown[]>('window.signIns')).length === 1, 'the sign-in to be asked for');
  assert.equal(await page.getByRole('button', { name: 'Start chat' }).isDisabled(), true, 'a sign-in left unfinished changes nothing');
  await page.locator('[data-part="sign-in"]').click();
  await page.locator('[data-part="readiness"]:not([data-tone]) frontier-badge[data-tone="success"]').waitFor();
  assert.deepEqual(await page.evaluate('window.signIns.at(-1)'), { runtimeId: claudeCode, workerId: 'w2' });
  assert.equal(await page.getByLabel('Prompt', { exact: true }).inputValue(), 'Fix the login page');
  assert.equal(await page.getByLabel('Worker', { exact: true }).inputValue(), 'w2');
  assert.equal(await page.getByRole('button', { name: 'Start chat' }).isDisabled(), false);
  await page.close();
});

test('on a Touch Surface a runtime not signed in says where to sign in, and offers no button for it', {}, async () => {
  const page = await open('deck-touch', undefined, signedOut);
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Worker', { exact: true }).selectOption('w2');
  await page.getByText("Claude Code is not signed in on Build server. Signing in is done from a Workstation's Models view. Claude Code is ready on Laptop.").waitFor();
  assert.equal(await page.getByRole('button', { name: /^Sign in/ }).count(), 0);
  await page.close();
});

const offeredModels = (page: Page, within: string) => page.locator(`${within} frontier-combobox:has(select option[value="opus"]) [role="option"]:not([hidden])`).allTextContents();
const starOf = (page: Page, within: string, model: string) => page.locator(`${within} frontier-combobox [role="option"]:not([hidden])`, { hasText: model }).locator('[data-part="star"]');

test('both model pickers list the starred models and the one chosen until something is typed, star in place while open, and follow a star changed elsewhere', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  const model = page.getByRole('combobox', { name: 'Model' });
  await model.click();
  const every = ["Agent's default", 'Opus 5.5', 'Sonnet 5.5', 'V4 Flash', 'V4 Flash, thinking', 'V4 Pro'];
  assert.deepEqual(await offeredModels(page, '.new-chat'), every, 'every model while none is starred');
  await shot(page, 'deck-new-chat-models');
  await starOf(page, '.new-chat', 'Sonnet 5.5').click();
  await eventually(async () => page.evaluate<boolean>(`window.installation.runtimes[0].reports.w1.models[1].versions[0].favorite === true`), 'the star to be kept');
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(await model.getAttribute('aria-expanded'), 'true', 'the list stays open under the person');
  await page.keyboard.press('Escape');
  await page.evaluate(`window.installation.star(${JSON.stringify(claudeCode)}, 'deepseek-v4-pro', true)`);
  await eventually(async () => { await model.click(); const offered = await offeredModels(page, '.new-chat'); await page.keyboard.press('Escape'); return JSON.stringify(offered) === JSON.stringify(["Agent's default", 'Sonnet 5.5', 'V4 Pro']); }, 'the default and the starred models alone');
  await model.click();
  await shot(page, 'deck-new-chat-starred');
  await page.keyboard.type('flash');
  assert.deepEqual(await offeredModels(page, '.new-chat'), ['V4 Flash', 'V4 Flash, thinking'], 'typing finds the others');
  await page.keyboard.press('Enter');
  await startChat(page, 'Fix the flaky login test');
  const inChat = page.locator('.composer').getByRole('combobox', { name: 'Model' });
  await inChat.click();
  await page.keyboard.type('opus');
  await page.keyboard.press('Enter');
  await eventually(async () => (await inChat.inputValue()) === 'Opus 5.5', 'the picker to show the model picked');
  await inChat.click();
  assert.deepEqual(await offeredModels(page, '.composer'), ["Agent's default", 'Opus 5.5', 'Sonnet 5.5', 'V4 Pro'], 'the starred, and the one in use');
  await page.evaluate("window.installation.favoriteFailure = 'The Host did not answer.'");
  await starOf(page, '.composer', 'V4 Pro').click();
  assert.deepEqual(await toasted(page), { text: 'The star was not changed. The Host did not answer. Trying again can work.', tone: 'danger' });
  await shot(page, 'deck-composer-starred');
  await page.close();
});

// A file put on an element as a person pastes it, or drops it.
const handFile = (page: Page, selector: string, how: 'paste' | 'drop', name: string, type: string, text: string) => page.evaluate(`(() => {
  const data = new DataTransfer();
  data.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} }));
  const target = document.querySelector(${JSON.stringify(selector)});
  const event = ${JSON.stringify(how)} === 'paste' ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
})()`);
// The files a form or a composer holds, as each chip reads.
const chipsOf = (page: Page, scope: string) => page.locator(`${scope} frontier-chip`).allTextContents();
// The kinds of the parts of each prompt a session was sent.
const partsSent = (page: Page, sessionId: string) => page.evaluate<string[][]>(`window.installation.sessionMap.get(${JSON.stringify(sessionId)}).prompts.map((prompt) => typeof prompt === 'string' ? ['words'] : prompt.map((part) => part.type === 'text' ? part.text : part.type === 'image' ? 'image' : part.uri))`);

test('files attached in the new chat form, by Attach, pasted on the prompt or dropped on the form, show as chips each removable, and go with the first prompt as the composer sends a prompt\'s', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  assert.equal(await page.getByText('Ask an agent anything', { exact: false }).count(), 0, 'the form says no lead: its heading, then the prompt');
  await page.getByLabel('Prompt', { exact: true }).fill('What do these say?');
  assert.equal(await page.getByRole('button', { name: 'Attach files' }).getAttribute('data-info'), 'Adds files to the first prompt, as dropping or pasting them on the form does.');
  await page.locator('.new-chat input[type="file"]').setInputFiles([{ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) }, { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes') }]);
  await handFile(page, '.new-chat textarea', 'paste', 'pasted.txt', 'text/plain', 'pasted words');
  await handFile(page, '.new-chat form', 'drop', 'dropped.csv', 'text/csv', 'a,b');
  await eventually(async () => (await chipsOf(page, '.new-chat')).length === 4, 'four files to be attached');
  assert.deepEqual(await chipsOf(page, '.new-chat'), ['shot.png · 4 byte', 'notes.md · 7 byte', 'pasted.txt · 12 byte', 'dropped.csv · 3 byte']);
  assert.equal(await page.getByLabel('Prompt', { exact: true }).inputValue(), 'What do these say?', 'a pasted file puts no words in the prompt');
  await said(page, 'files attached to a new chat');
  await shot(page, 'deck-new-chat-files');
  await page.getByRole('button', { name: 'Remove pasted.txt' }).click();
  assert.deepEqual(await chipsOf(page, '.new-chat'), ['shot.png · 4 byte', 'notes.md · 7 byte', 'dropped.csv · 3 byte']);
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]', { hasText: 'What do these say?' }).waitFor();
  await eventually(async () => (await partsSent(page, 'session-1')).length === 1, 'the first prompt');
  assert.deepEqual(await partsSent(page, 'session-1'), [['What do these say?', 'image', 'attachment:///notes.md', 'attachment:///dropped.csv']]);
  assert.equal(await page.locator('frontier-transcript [data-part="user"] img').count(), 1, 'the prompt shows with its files while the agent starts');
  assert.deepEqual(await chipsOf(page, '.composer'), [], 'the files went with the first prompt, so the composer holds none');
  await page.close();
});

test('a file sent as text shows in its turn as a chip that shows the text in place when pressed, and one sent as bytes as a chip that opens nothing, neither named as a path on the worker', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  const openedBefore = (await openedIn(page)).length;
  await page.getByLabel('Prompt', { exact: true }).fill('Read these');
  await page.locator('.new-chat input[type="file"]').setInputFiles([
    { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes') },
    { name: 'brief.pdf', mimeType: 'application/pdf', buffer: Buffer.from([37, 80, 68, 70, 0]) },
  ]);
  await page.getByRole('button', { name: 'Start chat' }).click();
  await eventually(async () => (await partsSent(page, 'session-1')).length === 1, 'the first prompt');
  const sent = await partsSent(page, 'session-1');
  assert.deepEqual(sent, [['Read these', 'attachment:///notes.md', 'attachment:///brief.pdf']]);
  const turn = page.locator('frontier-transcript [data-part="user"]', { hasText: 'Read these' });
  const textFile = turn.locator('details[data-part="attachment"]');
  await textFile.waitFor();
  assert.deepEqual((await textFile.locator('> summary frontier-chip').allTextContents()).map((said) => said.includes('notes.md')), [true]);
  assert.deepEqual((await turn.locator('frontier-chip[data-part="attachment"]').allTextContents()).map((said) => said.includes('brief.pdf')), [true]);
  const buttons = await turn.locator('button[data-part="attachment"]').count();
  assert.equal(buttons, 0, 'no file in the turn offers to open a path on the worker');
  assert.equal(await textFile.locator('pre').isVisible(), false, 'the text is hidden until the chip is pressed');
  await textFile.locator('> summary').click();
  assert.equal(await textFile.locator('pre code').textContent(), '# Notes');
  assert.equal((await openedIn(page)).length, openedBefore, 'pressing the chip opened nothing beside the chat');
  await said(page, 'a turn holding a file sent as text, pressed open, and one sent as bytes');
  await shot(page, 'deck-first-prompt-text-file');
  await page.close();
});

test('a file the agent does not take starts the chat and sends nothing: its words and files come back in the composer with the refusal said, and go once the file is removed', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.evaluate('window.installation.agentCapabilities = { image: false, audio: false, embeddedContext: true }');
  await page.getByLabel('Prompt', { exact: true }).fill('Does this look right?');
  await page.locator('.new-chat input[type="file"]').setInputFiles([{ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) }, { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes') }]);
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('.composer frontier-chip').first().waitFor();
  assert.deepEqual(await chipsOf(page, '.composer'), ['shot.png · 4 byte', 'notes.md · 7 byte'], 'the files are back in the composer');
  await eventually(async () => (await page.locator('.composer textarea').inputValue()) === 'Does this look right?', 'the words to be back in the composer');
  assert.equal(await page.locator('.below-composer .problem').textContent(), 'This agent does not take images, so nothing was sent: shot.png.', 'what was refused, and nothing of what to do about it');
  assert.deepEqual(await promptsDrawn(page), [], 'nothing was sent, so no turn is drawn');
  assert.deepEqual(await partsSent(page, 'session-1'), []);
  await said(page, 'a first prompt refused');
  await shot(page, 'deck-new-chat-refused');
  await page.getByRole('button', { name: 'Remove shot.png' }).click();
  await page.locator('.composer textarea').press('Enter');
  await eventually(async () => (await partsSent(page, 'session-1')).length === 1, 'the prompt to go once the image is removed');
  assert.deepEqual(await partsSent(page, 'session-1'), [['Does this look right?', 'attachment:///notes.md']]);
  const chatId = await chatIdOf(page, 'Does this look right?');
  await eventually(async () => (await page.evaluate<unknown>(`window.installation.store.peek('chats/${chatId}').unsent`)) === null, 'the record to keep nothing unsent once a prompt went');
  await page.close();
});

test('a project added while the new chat form is open is offered at once', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await optionsOf(page, 'project')).length > 1, 'the projects');
  assert.equal((await optionsOf(page, 'project')).includes('agent-proof'), false);
  await page.evaluate("window.installation.addProject('agent-proof', 'w1', '/scratch/agent-proof')");
  await eventually(async () => (await optionsOf(page, 'project')).includes('agent-proof'), 'the project added in Projects to be offered');
  await page.close();
});

test('the new chat form starts a chat in a new worktree of a project of the worker, on a branch from its base named from the work name, its setup said', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-opencode');
  assert.deepEqual(await optionsOf(page, 'project'), ['No project', 'frontier', 'gone · Its directory is gone from Laptop. (disabled)'], 'each project of the worker, one that cannot be worked in shown with why and not chosen');
  await chooseProject(page, 'frontier');
  assert.deepEqual(await optionsOf(page, 'workspace'), ['A new branch from main', 'A new worktree on a branch that exists', 'Its own checkout', 'fix-login', 'old-branch · Its directory is gone from Laptop. (disabled)'], 'a new worktree from the base, or a workspace of the project to share');
  assert.equal(await page.getByLabel('Work in', { exact: true }).inputValue(), '');
  assert.equal(await page.getByLabel('Work name', { exact: true }).getAttribute('data-info'), "Names the new worktree's branch, such as fix-login, which Frontier names when it is left empty.", 'the work name says in its info that it names the branch');
  assert.equal(await page.locator('frontier-session-start [data-part="setup"]').textContent(), "The project's setup runs as the new worktree is made: npm ci");
  await page.getByLabel('Work name', { exact: true }).fill('Fix login');
  assert.deepEqual(await pickersOf(page), ['Worker: Laptop', 'Project: frontier', 'Work in: A new branch from main', 'Work name: Fix login', 'Runtime: OpenCode · ready', "Model: Agent's default", 'Permissions: Allow everything']);
  await said(page, 'a project to work in');
  await shot(page, 'deck-new-chat-project');
  await page.getByLabel('Prompt', { exact: true }).fill('Start on the login fix');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('[data-part="user"]').first().waitFor();
  const calls = await page.evaluate<{ input: Record<string, unknown> }[]>('window.installation.calls');
  assert.deepEqual([calls[0]?.input.projectId, calls[0]?.input.workName, calls[0]?.input.workspaceId], ['frontier', 'Fix login', undefined]);
  assert.equal(calls[0]?.input.runtimeId, 'github.com/frontierengineer/application-opencode');
  await eventually(async () => /OpenCode on Laptop · frontier · fix-login-2$/.test((await page.locator('.conversation-header .meta').textContent()) ?? ''), 'the chat to name its project and the branch Frontier named, fix-login being taken');
  await page.close();
});

test('the new chat form starts a chat in a new worktree on a branch that exists, chosen of the project\'s own that no worktree is on or typed, and asks for its name', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await chooseProject(page, 'frontier');
  await page.getByLabel('Work in', { exact: true }).selectOption({ label: 'A new worktree on a branch that exists' });
  const offered = () => page.locator('frontier-session-start datalist option').evaluateAll((list) => list.map((option) => (option as HTMLOptionElement).value));
  await eventually(async () => (await offered()).length > 0, 'the branches of the project');
  assert.deepEqual(await offered(), ['main', 'release-2'], 'a branch a worktree is on is one of the workspaces instead');
  assert.equal(await page.getByLabel('Work name', { exact: true }).count(), 0, 'a branch that exists has its name');
  assert.equal(await page.locator('frontier-session-start [data-part="setup"]').textContent(), "The project's setup runs as the new worktree is made: npm ci");
  await page.getByLabel('Prompt', { exact: true }).fill('Carry on the release');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await eventually(async () => (await page.locator('.new-chat [role="alert"]').textContent()) === 'Name the branch the new worktree is on.', 'the branch to be asked for');
  await page.getByLabel('Branch', { exact: true }).fill('release-2');
  assert.deepEqual((await pickersOf(page)).slice(1, 4), ['Project: frontier', 'Work in: A new worktree on a branch that exists', 'Branch: release-2']);
  await shot(page, 'deck-new-chat-branch');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('[data-part="user"]').first().waitFor();
  const calls = await page.evaluate<{ input: Record<string, unknown> }[]>("window.installation.calls.filter(({ method }) => method === 'create-chat')");
  assert.deepEqual([calls.length, calls[0]?.input.projectId, calls[0]?.input.branch, calls[0]?.input.workName, calls[0]?.input.workspaceId], [1, 'frontier', 'release-2', undefined, undefined]);
  await eventually(async () => /Claude Code on Laptop · frontier · release-2$/.test((await page.locator('.conversation-header .meta').textContent()) ?? ''), 'the chat to name the branch it is on');
  await page.close();
});

test('the new chat form shares a workspace of a project already there, which takes no work name and runs no setup', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await chooseProject(page, 'frontier');
  await page.getByLabel('Work in', { exact: true }).selectOption({ label: 'fix-login' });
  assert.equal(await page.getByLabel('Work name', { exact: true }).count(), 0, 'a workspace already there has its branch');
  assert.equal(await page.locator('frontier-session-start [data-part="setup"]').isVisible(), false, 'no worktree is made, so no setup runs');
  await said(page, 'a workspace to share');
  await chooseProject(page, 'No project');
  assert.equal(await page.locator('select[name="workspace"]').count(), 0, 'with no project there is nothing to choose in one');
  await chooseProject(page, 'frontier');
  assert.equal(await page.getByLabel('Work in', { exact: true }).inputValue(), '', 'a project chosen again starts on a new branch');
  await page.getByLabel('Work in', { exact: true }).selectOption({ label: 'fix-login' });
  await page.getByLabel('Prompt', { exact: true }).fill('Review the login fix');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('[data-part="user"]').first().waitFor();
  const calls = await page.evaluate<{ input: Record<string, unknown> }[]>('window.installation.calls');
  assert.deepEqual([calls[0]?.input.workspaceId, calls[0]?.input.projectId, calls[0]?.input.workName], ['frontier:fix-login', undefined, undefined]);
  await eventually(async () => /Claude Code on Laptop · frontier · fix-login$/.test((await page.locator('.conversation-header .meta').textContent()) ?? ''), 'the chat to name the workspace it shares');
  await page.close();
});

test('a new chat starts as the Surface last started one: its worker, runtime, model and settings, project and where in it, so most need only a prompt', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await chooseProject(page, 'frontier');
  await page.getByLabel('Work in', { exact: true }).selectOption({ label: 'Its own checkout' });
  await page.getByRole('combobox', { name: 'Model' }).click();
  await page.keyboard.type('opus');
  await page.keyboard.press('Enter');
  await page.getByLabel('Effort', { exact: true }).selectOption('high');
  await page.getByLabel('Prompt', { exact: true }).fill('Look at the login page');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  const calls = await page.evaluate<{ input: Record<string, unknown> }[]>('window.installation.calls');
  assert.deepEqual([calls[0]?.input.workspaceId, calls[0]?.input.model], ['frontier:checkout', { modelId: 'opus', settings: { effort: 'high' } }]);
  assert.deepEqual(await page.evaluate("window.surfacePreferences.get('defaults')"), { runtimeId: 'github.com/frontierengineer/application-claude-code', workerId: 'w1', model: { modelId: 'opus', settings: { effort: 'high' } }, projectId: 'frontier', workIn: 'checkout' });
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).length === 7, 'the pickers of the chat started last');
  assert.deepEqual(await pickersOf(page), ['Worker: Laptop', 'Project: frontier', 'Work in: Its own checkout', 'Runtime: Claude Code · ready', 'Model: Opus 5.5', 'Effort: High', 'Permissions: Allow everything'], 'the next new chat starts where the last one did');
  await said(page, 'a new chat as the last started');
  await shot(page, 'deck-new-chat-remembered');
  await page.close();
});

test('the new chat form offers the runtime\'s permission modes after the model, starting on the one the last chat started in, else Allow everything, and keeps the one a chat starts in', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).length === 5, 'the pickers');
  const permissions = page.getByLabel('Permissions', { exact: true });
  const hint = page.locator('frontier-session-start [data-part="pickers"] > [data-part="field"]', { has: page.locator('select[name="permissionMode"]') }).locator('small');
  assert.deepEqual(await optionsOf(page, 'permissionMode'), ['Ask for approval', 'Auto', 'Allow everything'], 'the modes Claude Code offers');
  assert.deepEqual([await permissions.inputValue(), await hint.textContent()], ['allow', 'Acts without asking you.'], 'with no chat started yet, the agent acts without asking');
  await permissions.selectOption('ask');
  assert.equal(await hint.textContent(), 'Asks before every edit and command.', 'what the mode chosen means is said under it');
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-opencode');
  assert.deepEqual(await optionsOf(page, 'permissionMode'), ['Ask for approval', 'Allow everything'], 'OpenCode ties no mode of its agent to Auto');
  assert.equal(await permissions.inputValue(), 'ask', 'a choice the runtime offers too stays');
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-claude-code');
  await said(page, 'the permission modes');
  await shot(page, 'deck-new-chat-permissions');
  await startChat(page, 'Fix the flaky login test');
  const calls = await page.evaluate<{ method: string; input: Record<string, unknown> }[]>('window.installation.calls');
  assert.equal(calls.find((call) => call.method === 'create-chat')?.input.permissionMode, 'ask');
  assert.equal(await page.evaluate("window.installation.store.peek('settings/permission-mode')"), 'ask', 'the mode the chat started in is kept for the next');
  assert.equal(await page.evaluate("window.installation.sessionMap.get('session-1').permissionMode()"), 'ask');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).includes('Permissions: Ask for approval'), 'the next new chat to start on the mode the last one started in');
  await page.close();
});

test('a mode kept that the runtime chosen does not offer gives way to Allow everything, and comes back with a runtime that offers it', {}, async () => {
  const page = await open('deck', undefined, "window.installation.store.seed('settings/permission-mode', 'auto')");
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await pickersOf(page)).includes('Permissions: Auto'), 'the mode the last chat started in');
  assert.equal(await page.locator('frontier-session-start [data-part="pickers"] small', { hasText: 'The agent decides what is safe, and asks you about the rest.' }).count(), 1);
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-opencode');
  assert.equal(await page.getByLabel('Permissions', { exact: true }).inputValue(), 'allow');
  await page.getByLabel('Runtime', { exact: true }).selectOption('github.com/frontierengineer/application-claude-code');
  assert.equal(await page.getByLabel('Permissions', { exact: true }).inputValue(), 'auto');
  await page.close();
});

test('an agent asking for approval: the composer\'s Permissions select sets how far it acts, each request is drawn in the transcript and answered there, the badge counts the chats that wait, and the list marks them', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await eventually(async () => (await page.getByLabel('Mode', { exact: true }).count()) === 1, 'the modes');
  const permissions = page.getByLabel('Permissions', { exact: true });
  assert.deepEqual([await permissions.locator('option').allTextContents(), await permissions.inputValue()], [['Ask for approval', 'Auto', 'Allow everything'], 'allow']);
  assert.deepEqual([await permissions.getAttribute('data-size'), await permissions.getAttribute('data-variant')], ['small', 'ghost'], "the Design System's small ghost select, as the mode's");
  assert.equal(await page.evaluate<boolean>("(() => { const [permissions, mode] = ['Permissions', 'Mode'].map((name) => document.querySelector(`.composer select[aria-label=\"${name}\"]`)); return Boolean(permissions && mode && permissions.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING); })()"), true, 'the Permissions select sits left of the mode select');
  await permissions.selectOption('ask');
  await eventually(async () => JSON.stringify(await page.evaluate("window.installation.sessionMap.get('session-1').permissionModeCalls")) === '["ask"]', 'the session to be set to ask');
  await eventually(async () => (await page.evaluate<string>("(async () => (await window.installation.store.getJson((await window.installation.store.list('chats/')).value[0])).value.permissionMode)()")) === 'ask', 'the chat to keep the mode for a session it resumes on');
  assert.equal(await permissions.inputValue(), 'ask');

  await page.getByLabel('Prompt', { exact: true }).fill('Run the suite');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await page.evaluate("(() => { const session = window.installation.sessionMap.get('session-1'); session.emit({ type: 'tool_call', callId: 'call-test', name: 'Bash', input: { command: 'npm test' }, partial: false, toolKind: 'execute', status: 'pending', locations: [], content: [], timestamp: window.installation.now() }); session.ask({ requestId: 'r1', callId: 'call-test', title: 'npm test', toolKind: 'execute' }); })()");
  const drawn = () => page.evaluate<unknown[]>("document.querySelector('frontier-transcript').permissions");
  const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }];
  await eventually(async () => JSON.stringify(await drawn()) === JSON.stringify([{ requestId: 'r1', callId: 'call-test', title: 'npm test', toolKind: 'execute', options }]), 'the request in the transcript');
  const row = page.locator('frontier-transcript [data-part="permission"]');
  await row.waitFor();
  assert.deepEqual([await row.getAttribute('aria-label'), await row.locator('[data-part="permission-title"]').textContent(), await row.getByRole('button').allTextContents()], ['Run this command?', 'npm test', ['Allow', 'Always allow', 'Reject']], 'the request drawn in Chat\'s words, the agent\'s options as its buttons');
  await eventually(async () => (await page.locator('frontier-transcript [data-part="working"]').textContent()) === 'Waiting for your approval…', 'the working line to say the agent waits for approval');
  const badge = () => page.evaluate<{ badgeId: string; text?: string; variant?: string | null } | undefined>('window.badgeUpdates.at(-1)');
  await eventually(async () => JSON.stringify(await badge()) === JSON.stringify({ badgeId: 'approvals', text: '1', variant: 'warning' }), 'the badge to count the chat that waits');
  await eventually(async () => (await page.locator('.list-pane [data-state="approval"]').count()) === 1, 'the list to mark the chat that waits');
  assert.equal(await page.locator('.list-pane [data-state="approval"]').textContent(), 'Waits for approval');
  await said(page, 'a request waits');
  await shot(page, 'deck-approval');

  // An answer a Surface sends of its own, as one whose row was drawn before another Surface answered.
  const press = (requestId: string, optionId: string) => page.evaluate(`document.querySelector('frontier-transcript').dispatchEvent(new CustomEvent('frontier-permission', { detail: { requestId: ${JSON.stringify(requestId)}, optionId: ${JSON.stringify(optionId)} }, bubbles: true }))`);
  await row.getByRole('button', { name: 'Allow', exact: true }).click();
  await eventually(async () => JSON.stringify(await page.evaluate("window.installation.sessionMap.get('session-1').answers")) === JSON.stringify([{ requestId: 'r1', optionId: 'allow' }]), 'the request to be answered');
  await eventually(async () => (await drawn()).length === 0 && (await row.count()) === 0, 'the answered request to leave the transcript');
  await eventually(async () => JSON.stringify(await badge()) === JSON.stringify({ badgeId: 'approvals', text: '', variant: null }), 'the badge to empty');
  await eventually(async () => (await page.locator('.list-pane [data-state="approval"]').count()) === 0, 'the list to stop marking it');

  // Answered on another Surface first: said lightly, as the request has left already.
  await press('r1', 'allow');
  assert.deepEqual(await toasted(page), { text: 'The request was not answered. It was already answered, here or on another surface.', tone: 'danger' });

  // A press the platform could not deliver leaves the request's buttons to be pressed again.
  await page.evaluate("(() => { const session = window.installation.sessionMap.get('session-1'); session.ask({ requestId: 'r2', callId: 'call-test', title: 'npm test -- --update', toolKind: 'execute' }); })()");
  await eventually(async () => (await drawn()).length === 1, 'the second request');
  await page.evaluate("window.kept = document.querySelector('frontier-transcript').permissions; window.installation.sessionMap.get('session-1').answerFailure = { ok: false, unavailable: true, message: 'Laptop cannot be reached.' }");
  await row.getByRole('button', { name: 'Reject', exact: true }).click();
  assert.deepEqual(await toasted(page), { text: 'The request was not answered. Laptop cannot be reached.', tone: 'danger' });
  assert.equal(await page.evaluate<boolean>("document.querySelector('frontier-transcript').permissions !== window.kept && document.querySelector('frontier-transcript').permissions.length === 1"), true, 'the requests are set again, so their buttons can be pressed again');
  await eventually(async () => !(await row.getByRole('button', { name: 'Reject', exact: true }).isDisabled()), 'the buttons to be taken up again');

  // A mode the agent did not take gives way to the one it runs in.
  await page.evaluate("window.installation.sessionMap.get('session-1').permissionModeFailure = { ok: false, retriable: true, message: 'the worker did not answer' }");
  await permissions.selectOption('auto');
  assert.deepEqual(await toasted(page), { text: 'The permissions were not changed. The worker did not answer. Trying again can work.', tone: 'danger' });
  await eventually(async () => (await permissions.inputValue()) === 'ask', 'the mode in use to show');
  await page.close();
});

test('the open chat says it waits for approval as its agent asks, and stops as the request is answered, a few seconds before the Host\'s record has it; the list of chats and the badge go by the record', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await page.getByLabel('Prompt', { exact: true }).fill('Run the suite');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  const row = page.locator('frontier-transcript [data-part="permission"]');
  const header = page.locator('.conversation-header frontier-badge[data-state]').first();
  const listed = page.locator('.list-pane [data-state]').first();
  const badge = () => page.evaluate<{ badgeId: string; text?: string; variant?: string | null } | undefined>('window.badgeUpdates.at(-1)');
  const states = async () => [await header.getAttribute('data-state'), await listed.getAttribute('data-state'), (await badge())?.text ?? ''];
  await eventually(async () => JSON.stringify(await states()) === JSON.stringify(['running', 'running', '']), 'the turn to run');
  // The worker reports what its agent holds every few seconds, so the Host's record does not count the request yet.
  await page.evaluate("(() => { const session = window.installation.sessionMap.get('session-1'); session.reportPending(0); session.emit({ type: 'tool_call', callId: 'call-test', name: 'Bash', input: { command: 'npm test' }, partial: false, toolKind: 'execute', status: 'pending', locations: [], content: [], timestamp: window.installation.now() }); session.ask({ requestId: 'r1', callId: 'call-test', title: 'npm test', toolKind: 'execute' }); })()");
  await row.waitFor();
  await eventually(async () => JSON.stringify(await states()) === JSON.stringify(['approval', 'running', '']), 'the header to say it waits as the row shows, the list and the badge on the record');
  await page.evaluate("window.installation.sessionMap.get('session-1').reportPending(1)");
  await eventually(async () => JSON.stringify(await states()) === JSON.stringify(['approval', 'approval', '1']), 'the list and the badge to follow the record');
  // Answered, the header says so at once; the record counts the request a few seconds longer.
  await row.getByRole('button', { name: 'Allow', exact: true }).click();
  await eventually(async () => (await row.count()) === 0, 'the answered request to leave');
  await eventually(async () => JSON.stringify(await states()) === JSON.stringify(['running', 'approval', '1']), 'the header to say it runs again');
  await page.evaluate("window.installation.sessionMap.get('session-1').reportPending(null)");
  await eventually(async () => JSON.stringify(await states()) === JSON.stringify(['running', 'running', '']), 'the list and the badge to follow the record');
  await page.close();
});

test('real-time talk takes no spoken answer to a request: what is said while the agent waits is not sent, and talk carries on once the request is answered on screen', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await page.getByRole('button', { name: 'Talk in real time' }).click();
  await page.locator('.realtime-status').getByText('Listening').waitFor();
  await speak(page, 'u1', 'Run the suite.');
  await eventually(async () => (await promptsSent(page, 'session-1')).length === 2, 'what was said to be sent');
  await page.evaluate("window.installation.sessionMap.get('session-1').ask({ requestId: 'r1', callId: 'call-x', title: 'npm test', toolKind: 'execute' })");
  await page.locator('.realtime-status').getByText('Answer the request on screen').waitFor();
  await speak(page, 'u2', 'Yes, go ahead.');
  await page.locator('.realtime-status').getByText("What you said was not sent: answer the agent's request on screen.").waitFor();
  assert.equal((await promptsSent(page, 'session-1')).length, 2, 'a spoken yes is no answer, and no prompt');
  assert.deepEqual(await page.evaluate("window.installation.sessionMap.get('session-1').canceled"), [], 'nor does it cancel the turn that waits');
  assert.equal(await page.evaluate("window.installation.sessionMap.get('session-1').held.length"), 1, 'the request still waits');
  await page.locator('frontier-transcript [data-part="permission"]').getByRole('button', { name: 'Allow', exact: true }).click();
  await eventually(async () => (await page.evaluate<number>("window.installation.sessionMap.get('session-1').held.length")) === 0, 'the request to be answered on screen');
  await page.locator('.realtime-status').getByText('The agent is answering').waitFor();
  await page.close();
});

test('a chat whose agent takes long to start shows at once as starting, with its prompt, then runs', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.evaluate('window.installation.createDelay = 3000');
  await page.getByLabel('Prompt', { exact: true }).fill('Review the open pull request');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('.composer .status').getByText('Starting…').waitFor({ timeout: 1000 });
  assert.equal(await page.locator('form[aria-label="Send a prompt"] button[type="submit"]').isDisabled(), true, 'nothing more is sent while the agent starts');
  assert.equal(await page.locator('.list-pane frontier-list frontier-badge').first().textContent(), 'Starting');
  assert.deepEqual(await page.locator('[data-part="user"]').allTextContents(), ['Review the open pull request'], 'the prompt shows while the agent starts');
  await shot(page, 'deck-starting');
  await eventually(async () => (await page.locator('.list-pane frontier-list frontier-badge').first().textContent()) === 'Running', 'the agent to start and run the prompt', 150);
  assert.equal(await page.locator('[data-part="user"]').count(), 1);
  await page.close();
});

const listedOf = (page: Page) => page.locator('.list-pane [data-part="row"]').allTextContents();

test("while a chat's agent starts it shows a throbber and Starting…, never that the agent is not running, though its session is listed inactive; one not connected after 30 seconds says so with its last step, after a reload too, until the agent opens", {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.evaluate("window.installation.createSteps = ['Launching Claude Code on w1']; window.installation.createHold = new Promise((resolve) => { window.openAgent = resolve; }); undefined");
  await page.getByLabel('Prompt', { exact: true }).fill('Review the open pull request');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  const status = page.locator('.composer .status');
  await status.getByText('Starting…').waitFor({ timeout: 1000 });
  await status.getByRole('progressbar', { name: 'The agent is starting' }).waitFor();
  await eventually(async () => await page.evaluate<boolean>("window.installation.sessionMap.size === 1"), 'the session to be listed');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const quiet = async (when: string) => {
    assert.equal(await page.getByText('The agent is not running').count(), 0, when);
    assert.equal(await page.getByText('Prompts wait until the agent runs again.').count(), 0, when);
    assert.equal(await page.getByText('The agent is working.').isVisible(), false, when);
    assert.equal((await listedOf(page)).length, 1, `${when}: its session is not listed a second time`);
  };
  await quiet('as its session opens');
  assert.equal(await page.getByText('The agent has not connected yet').count(), 0);
  await shot(page, 'deck-starting-throbber');
  await page.evaluate("(() => { const [key] = [...window.installation.store.entries.keys()].filter((entry) => entry.startsWith('chats/')); const chat = window.installation.store.peek(key); window.installation.store.seed(key, { ...chat, starting: { ...chat.starting, late: true } }); })()");
  const notice = page.locator('.notices > [role]');
  await notice.getByText('The agent has not connected yet').waitFor();
  assert.match(await notice.textContent() ?? '', /Launching Claude Code on Laptop/);
  await quiet('as it is late');
  await shot(page, 'deck-starting-late');
  await page.evaluate("document.body.replaceChildren(); window.deck.instances.length = 0; window.mountView('phone')");
  await page.locator('.notices > [role]').getByText('The agent has not connected yet').waitFor();
  await page.locator('.composer .status').getByText('Starting…').waitFor();
  await page.evaluate('window.openAgent()');
  await eventually(async () => await page.locator('.notices > [role]').count() === 0 && await page.getByText('Starting…').count() === 0, 'the message to go as the agent opens');
  assert.deepEqual(await promptsSent(page, 'session-1'), [['Review the open pull request']]);
  await page.close();
});

test("an agent that did not open says why in the runtime's words as its start ends", {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.evaluate("window.installation.createInactive = 'Not signed in. Run `claude login`.'");
  await page.getByLabel('Prompt', { exact: true }).fill('Review the open pull request');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('.notices > [role]').getByText('Not signed in. Run `claude login`.').waitFor({ timeout: 2000 });
  assert.equal(await page.locator('.composer .status progress').count(), 0);
  await page.close();
});

test('a chat left starting by a Host that stopped is settled as a view opens on it: it says so, offers to start again, and its prompt is back in the composer', {}, async () => {
  const page = await open('deck', undefined, `window.installation.store.seed('chats/lost', { id: 'lost', title: 'Tidy up', runtimeId: window.installation.runtimes[0].id, workerId: 'w1', project: null, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: Date.now() - 5000, lastPromptAt: null, releasedAt: null, starting: { since: Date.now() - 5000, prompt: 'Tidy the README' }, startFailure: null, unsent: null })`, false);
  await page.locator('.list-pane [data-part="row"]').first().click();
  const notice = page.locator('.notices > [role]');
  await notice.getByText('Frontier stopped while the agent was starting.').waitFor();
  assert.equal(await page.locator('.composer textarea').inputValue(), 'Tidy the README');
  assert.equal(await page.locator('.below-composer .problem').textContent(), '');
  await notice.getByRole('button', { name: 'Try again' }).click();
  await eventually(async () => (await page.locator('.list-pane frontier-list frontier-badge').first().textContent()) === 'Ready', 'the agent to start again');
  await page.close();
});

test('a chat whose agent is not open shows what it can, and the whole conversation once the agent opens again', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Summarize the changelog');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('The changelog lists three fixes.')");
  await page.evaluate('window.finish()');
  await page.getByText('The changelog lists three fixes.').waitFor();
  await page.evaluate("(() => { const session = window.installation.sessionMap.get('session-1'); session.active = false; session.reason = 'Its worker restarted.'; window.installation.changed('session', 'session-1'); })()");
  await page.getByText('The agent is not running').waitFor();
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.locator('.list-pane [data-part="row"]').first().click();
  await new Promise((resolve) => setTimeout(resolve, 6000));
  assert.equal(await page.getByText('Only the live conversation shows').count(), 0, 'an agent that is not open is not taken as one that cannot replay');
  await page.evaluate("(() => { const session = window.installation.sessionMap.get('session-1'); session.active = true; session.reason = null; window.installation.changed('session', 'session-1'); })()");
  await page.getByText('The changelog lists three fixes.').waitFor({ timeout: 2000 });
  assert.equal(await page.getByText('Only the live conversation shows').count(), 0);
  await page.close();
});

test('a chat whose transcript is lost as a connection drops follows it again within a few seconds and reads what was written meanwhile, and one whose loss cannot be tried again does not', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Summarize the changelog');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('The changelog lists three fixes.')");
  await page.evaluate('window.finish()');
  await page.getByText('The changelog lists three fixes.').waitFor();
  const written = (text: string): string => `(() => { const session = window.installation.sessionMap.get('session-1'); session.history.push({ type: 'text', id: ${JSON.stringify(text)}, delta: '', partial: false, text: ${JSON.stringify(text)}, timestamp: window.installation.now() }); })()`;
  const followers = (): Promise<number> => page.evaluate<number>("window.installation.sessionMap.get('session-1').followers.size");
  assert.equal(await followers(), 1);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await page.evaluate(written('A fourth fix landed meanwhile.'));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await page.getByText('A fourth fix landed meanwhile.').count(), 0, 'what nobody told the view of is not read by itself');
  await page.evaluate("window.installation.sessionMap.get('session-1').followers.lose({ ok: false, message: 'The connection dropped.', retriable: true })");
  await page.getByText('A fourth fix landed meanwhile.').waitFor({ timeout: 4000 });
  assert.equal(await followers(), 1, 'and it follows the transcript again');
  await page.evaluate("window.installation.sessionMap.get('session-1').followers.lose({ ok: false, message: 'The session was removed.', retriable: false })");
  await page.evaluate(written('Nobody reads this.'));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.deepEqual([await followers(), await page.getByText('Nobody reads this.').count()], [0, 0]);
  await page.close();
});

test('the chats are read again once a watch of the store lost as a connection dropped is opened again: one renamed meanwhile shows its name, and one removed meanwhile is gone', {}, async () => {
  const page = await open('deck', undefined, `window.installation.store.seed('chats/gone', { id: 'gone', title: 'Tidy up', runtimeId: window.installation.runtimes[0].id, workerId: 'w1', project: null, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: Date.now() - 5000, lastPromptAt: Date.now() - 4000, releasedAt: null, starting: null, startFailure: null, unsent: null }); window.installation.store.seed('chats/kept', { id: 'kept', title: 'Read the changelog', runtimeId: window.installation.runtimes[0].id, workerId: 'w1', project: null, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: Date.now() - 5000, lastPromptAt: Date.now() - 4000, releasedAt: null, starting: null, startFailure: null, unsent: null })`);
  const row = (title: string) => page.locator('.list-pane [data-part="row"]').getByText(title);
  await row('Tidy up').waitFor();
  await row('Read the changelog').waitFor();
  await page.evaluate("(() => { const { entries } = window.installation.store; entries.delete('chats/gone'); entries.get('chats/kept').value.title = 'Renamed meanwhile'; })()");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(await row('Tidy up').count(), 1, 'what the store did not tell is not known');
  await page.evaluate("window.installation.store.lose({ ok: false, message: 'The connection dropped.', retriable: true })");
  await row('Renamed meanwhile').waitFor({ timeout: 5000 });
  assert.equal(await row('Tidy up').count(), 0);
  await page.close();
});

test('the mode select shows once the agent reports its modes, after the chat opened, and follows a mode the agent switched to itself', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.evaluate("window.installation.reportDelay = 1500; window.installation.agentModes = [{ id: 'default', name: 'Default', description: 'Asks before it edits.' }, { id: 'plan', name: 'Plan', description: 'Plans without editing.' }, { id: 'auto', name: 'Accept edits', description: 'Edits without asking.' }]");
  await page.getByLabel('Prompt', { exact: true }).fill('Plan the relay queue');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  assert.equal(await page.getByLabel('Mode', { exact: true }).count(), 0, 'no modes before the agent reports them');
  const mode = page.getByLabel('Mode', { exact: true });
  await mode.waitFor({ timeout: 3000 });
  assert.deepEqual([await mode.locator('option').allTextContents(), await mode.inputValue()], [['Default', 'Plan', 'Accept edits'], 'default']);
  assert.deepEqual([await mode.getAttribute('data-size'), await mode.getAttribute('data-variant')], ['small', 'ghost'], "the Design System's small ghost select");
  await page.evaluate("window.installation.sessionMap.get('session-1').switchMode('plan')");
  await eventually(async () => (await mode.inputValue()) === 'plan', 'the mode the agent switched to');
  await page.close();
});

test('the commands the agent offers show in the composer bar once it lists them, never in the transcript, follow a list it changes, and one chosen starts the prompt', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Review the relay');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  const commands = page.getByLabel('Commands', { exact: true });
  assert.equal(await commands.count(), 0, 'no commands before the agent lists them');
  await page.evaluate("window.installation.sessionMap.get('session-1').listCommands([{ name: 'review', description: 'Review the branch' }, { name: 'init', description: '' }])");
  await commands.waitFor({ timeout: 3000 });
  assert.deepEqual(await commands.locator('option').allTextContents(), ['Commands', '/review', '/init']);
  assert.deepEqual([await commands.getAttribute('data-size'), await commands.getAttribute('data-variant')], ['small', 'ghost'], "the Design System's small ghost select");
  assert.equal(await page.locator('frontier-transcript [data-part="commands"]').count(), 0, 'the transcript holds no list of commands');
  await page.getByLabel('Prompt', { exact: true }).fill('the queue');
  await commands.selectOption('review');
  assert.equal(await page.getByLabel('Prompt', { exact: true }).inputValue(), '/review the queue');
  assert.equal(await commands.inputValue(), '', 'the select goes back to its name once a command is chosen');
  await commands.selectOption('init');
  assert.equal(await page.getByLabel('Prompt', { exact: true }).inputValue(), '/init the queue', 'a second command takes the place of the first');
  await page.evaluate("window.installation.sessionMap.get('session-1').listCommands([{ name: 'compact', description: 'Compacts the conversation' }])");
  await eventually(async () => JSON.stringify(await commands.locator('option').allTextContents()) === JSON.stringify(['Commands', '/compact']), 'the list the agent changed to');
  await page.close();
});

test('the compact panel shows the list or one chat at a time, with a way back', {}, async () => {
  const page = await open('compact', { width: 390, height: 780 });
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  const none = page.locator('.list-pane frontier-empty');
  assert.deepEqual(
    await none.evaluate((empty) => [...empty.children].map((child) => `${child.localName}:${(child.textContent ?? '').trim()}`)),
    ['svg:', 'h2:No chats yet', 'button:New chat'],
    'the empty list is its icon, its heading and the act that fills it',
  );
  assert.equal(await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).count(), 1, 'the act stands once while the list is empty');
  assert.equal(await page.locator('.list-pane frontier-list').isVisible(), false, 'no list is drawn beside the empty one');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByLabel('Prompt', { exact: true }).fill('Check on the nightly build');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('The nightly build is green.')");
  await page.getByText('The nightly build is green.').waitFor();
  await page.evaluate("window.installation.sessionMap.get('session-1').replay = false");
  await page.evaluate('window.finish()');
  await page.getByText('Only the live conversation shows').waitFor();
  assert.equal(await page.getByText('The nightly build is green.').count(), 1, 'what streamed in stays when the agent cannot replay');
  await shot(page, 'compact-chat');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  assert.equal(await page.locator('.list-pane [data-part="row"] [data-part="title"]').first().textContent(), 'Check on the nightly build');
  await shot(page, 'compact-list');
  const chatId = await page.evaluate<string>("(async () => (await window.installation.store.list('chats/')).value[0].slice('chats/'.length))()");
  await page.evaluate(`window.setPanelValues({ chat: 'not-a-chat' })`);
  assert.equal(await page.getByRole('heading', { name: 'Chats', exact: true }).isVisible(), true, 'a chat that Chat does not have is not followed');
  await page.evaluate(`window.setPanelValues({ chat: ${JSON.stringify(chatId)} })`);
  await page.getByRole('button', { name: 'Back to chats' }).waitFor();
  await page.close();
});

// Five chats Chat already has, ended: two in the project frontier, which Frontier now names Frontier app, one in a
// project Frontier no longer knows, named as it was, one in no project and one kept before Frontier had projects.
const fiveChats = `(async () => {
  const hour = 3600 * 1000;
  const now = Date.now();
  const claude = 'github.com/frontierengineer/application-claude-code';
  const opencode = 'github.com/frontierengineer/application-opencode';
  window.installation.projects[0].name = 'Frontier app';
  const project = (projectId, branch) => ({ projectId, title: projectId, workspaceId: projectId + ':' + branch, branch, workName: null });
  const chat = (id, title, runtimeId, workerId, place, created, prompted) => {
    const value = { id, title, runtimeId, workerId, model: null, agentDefinitionId: null, sessionId: null, agentSessionId: null, createdAt: now - created * hour, lastPromptAt: prompted === null ? null : now - prompted * hour, releasedAt: now };
    if (place !== undefined) value.project = place;
    return window.installation.store.putJson({ key: 'chats/' + id, value });
  };
  await Promise.all([
    chat('a', 'Fix the login race', claude, 'w1', project('frontier', 'fix-login'), 5, 1),
    chat('b', 'Tidy the docs', opencode, 'w1', null, 4, 3),
    chat('c', 'Speed up the build', claude, 'w2', project('tools', 'faster-build'), 3, 2),
    chat('d', 'An old question', claude, 'w1', undefined, 6, null),
    chat('e', 'Review the release', opencode, 'w1', project('frontier', 'release'), 1, 4),
  ]);
})()`;

// The list as it is drawn: each group's heading, or '' for a list in no group, and the names in it.
const listed = (page: Page) => page.locator('.list-pane frontier-list').evaluate((list) => {
  const groups = [...list.querySelectorAll('[data-part="group"]')];
  const names = (root: Element) => [...root.querySelectorAll('[data-part="row"] [data-part="title"]')].map((title) => title.textContent ?? '');
  return groups.length > 0 ? groups.map((group) => [document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent ?? '', ...names(group)]) : [['', ...names(list)]];
});
const listBy = (page: Page) => page.getByRole('combobox', { name: 'List by', exact: true });
// An assertion about what is drawn after a choice, which the view draws a moment later.
const holds = async (check: () => Promise<void>) => {
  for (const end = Date.now() + 10_000; ;) {
    try { return await check(); } catch (error) { if (Date.now() > end) throw error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
// What the list says under a name.
const detailOf = (page: Page, title: string) => page.locator('.list-pane [data-part="row"]', { has: page.locator('[data-part="title"]', { hasText: title }) }).locator('[data-part="detail"]').textContent();

test('Chats lists its chats and the sessions no chat runs in a group per project by default, those in no project last, or by when last active or created, by name, or per runtime or worker, as the Surface last chose', {}, async () => {
  const page = await open('deck', undefined, `${fiveChats}.then(() => window.installation.context({}).sessions.create({ runtimeId: 'github.com/frontierengineer/application-claude-code', workerId: 'w1', name: 'Sweep the docs' }))`);
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.locator('.list-pane [data-part="row"]').first().waitFor();
  assert.equal(await page.getByRole('tree', { name: 'Chats', exact: true }).count(), 1, 'the list is the Design System\'s, named Chats, a tree of its groups');
  assert.equal(await page.locator('.list-pane frontier-list').getByRole('treeitem', { expanded: true }).count(), 2, 'each project a group that shuts, No project one that does not');
  assert.equal(await listBy(page).inputValue(), 'project');
  await holds(async () => assert.deepEqual(await listed(page), [
    ['Frontier app', 'Fix the login race', 'Review the release'],
    ['tools', 'Speed up the build'],
    ['No project', 'Sweep the docs', 'Tidy the docs', 'An old question'],
  ], 'a group per project headed by its name as it is now, or as it was where Frontier no longer knows it, each most recently active first, a session no chat runs among them'));
  await holds(async () => assert.match((await detailOf(page, 'Fix the login race')) ?? '', /^Claude Code · fix-login · 1 hr\. ago$/, 'a chat says its branch, not the project its group names'));
  await holds(async () => assert.match((await detailOf(page, 'Sweep the docs')) ?? '', /^Laptop · /, 'a session no chat runs is listed by its name and says its worker'));
  await said(page, 'the list by project');
  await shot(page, 'deck-list-by-project');

  const order = listBy(page);
  await order.selectOption('active');
  await holds(async () => assert.deepEqual(await listed(page), [['', 'Sweep the docs', 'Fix the login race', 'Speed up the build', 'Tidy the docs', 'Review the release', 'An old question']], 'most recently active first, in no group'));
  await holds(async () => assert.equal(await page.getByRole('listbox', { name: 'Chats', exact: true }).count(), 1, 'in no group the list is a list box'));
  await holds(async () => assert.match((await detailOf(page, 'Fix the login race')) ?? '', /^Claude Code · Frontier app · fix-login · /, 'in no group a chat names its project'));
  await order.selectOption('created');
  await holds(async () => assert.deepEqual(await listed(page), [['', 'Sweep the docs', 'Review the release', 'Speed up the build', 'Tidy the docs', 'Fix the login race', 'An old question']], 'most recently created first'));
  await holds(async () => assert.match((await detailOf(page, 'Review the release')) ?? '', /· 1 hr\. ago$/, 'listed by when created, a chat says when it was created'));
  await order.selectOption('title');
  await holds(async () => assert.deepEqual(await listed(page), [['', 'An old question', 'Fix the login race', 'Review the release', 'Speed up the build', 'Sweep the docs', 'Tidy the docs']], 'by name, A to Z'));
  await order.selectOption('runtime');
  await holds(async () => assert.deepEqual(await listed(page), [['Claude Code', 'Sweep the docs', 'Fix the login race', 'Speed up the build', 'An old question'], ['OpenCode', 'Tidy the docs', 'Review the release']]));
  await holds(async () => assert.match((await detailOf(page, 'Fix the login race')) ?? '', /^Laptop · Frontier app · fix-login · /, 'in a runtime\'s group a chat names its worker instead'));
  await order.selectOption('worker');
  await holds(async () => assert.deepEqual(await listed(page), [['Build server', 'Speed up the build'], ['Laptop', 'Sweep the docs', 'Fix the login race', 'Tidy the docs', 'Review the release', 'An old question']]));
  await said(page, 'the list by worker');
  assert.equal(await page.evaluate("window.surfacePreferences.get('listOrder')"), 'worker', 'the Surface keeps the choice');
  await page.getByLabel('Find a chat', { exact: true }).fill('build server');
  await holds(async () => assert.deepEqual(await listed(page), [['Build server', 'Speed up the build']], 'a chat is found by its worker too'));
  await page.locator('.list-pane [data-part="row"]', { hasText: 'Speed up the build' }).press('Enter');
  await page.locator('.conversation-header h2', { hasText: 'Speed up the build' }).waitFor();
  await eventually(async () => (await page.locator('.list-pane [data-part="row"][aria-selected="true"] [data-part="title"]').textContent().catch(() => null)) === 'Speed up the build', 'Enter to open the chat in focus, and the list to mark it');
  await page.getByLabel('Find a chat', { exact: true }).fill('sweep');
  await holds(async () => assert.deepEqual(await listed(page), [['Laptop', 'Sweep the docs']], 'a session no chat runs is found by its name'));
  await page.locator('.list-pane [data-part="row"]', { hasText: 'Sweep the docs' }).press('Enter');
  await page.locator('.conversation-header h2', { hasText: 'Sweep the docs' }).waitFor();
  await page.evaluate("window.modalAnswers.push({ title: 'Docs, swept' })");
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.locator('.conversation-header h2', { hasText: 'Docs, swept' }).waitFor();
  await page.getByLabel('Find a chat', { exact: true }).fill('');
  await eventually(async () => (await listed(page)).flat().includes('Docs, swept'), 'the list to say the session\'s new name');
  await page.close();

  const again = await open('deck', undefined, `${fiveChats}.then(() => window.surfacePreferences.set('listOrder', 'created'))`, false);
  await again.locator('.list-pane [data-part="row"]').first().waitFor();
  assert.equal(await listBy(again).inputValue(), 'created', 'a view opened on the Surface lists as it last chose');
  assert.deepEqual(await listed(again), [['', 'Review the release', 'Speed up the build', 'Tidy the docs', 'Fix the login race', 'An old question']]);
  await again.close();
});

test('a person shuts a project by its heading and the Surface keeps it shut, until a chat in it is opened from elsewhere', {}, async () => {
  const page = await open('deck', undefined, fiveChats);
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  const tree = page.getByRole('tree', { name: 'Chats', exact: true });
  await tree.getByRole('treeitem', { name: 'Frontier app', expanded: true }).waitFor();
  await page.locator('.list-pane [data-group="frontier"] > [data-part="group-label"]').click();
  await tree.getByRole('treeitem', { name: 'Frontier app', expanded: false }).waitFor();
  assert.equal(await page.locator('.list-pane [data-part="row"]', { hasText: 'Fix the login race' }).isVisible(), false, "a shut project's chats are hidden");
  assert.equal(await page.evaluate("window.surfacePreferences.get('listCollapsed')"), 'frontier', 'the Surface keeps the groups shut');
  await shot(page, 'deck-list-shut');
  await page.locator('.list-pane [data-group="frontier"]').press('ArrowRight');
  await tree.getByRole('treeitem', { name: 'Frontier app', expanded: true }).waitFor();
  assert.equal(await page.evaluate("window.surfacePreferences.get('listCollapsed')"), '', 'and opened again by the keyboard');
  await page.locator('.list-pane [data-group="frontier"]').press('ArrowLeft');
  await tree.getByRole('treeitem', { name: 'Frontier app', expanded: false }).waitFor();

  await page.evaluate("window.setPanelValues({ chat: 'a', new: false })");
  await page.locator('.conversation-header h2', { hasText: 'Fix the login race' }).waitFor();
  await tree.getByRole('treeitem', { name: 'Frontier app', expanded: true }).waitFor();
  assert.equal(await page.locator('.list-pane [data-part="row"][aria-selected="true"] [data-part="title"]').textContent(), 'Fix the login race', 'a chat opened from elsewhere is shown in the list, its project opened');
  assert.equal(await page.evaluate("window.surfacePreferences.get('listCollapsed')"), '');
  await page.close();

  const again = await open('deck', undefined, `${fiveChats}.then(() => window.surfacePreferences.set('listCollapsed', 'tools'))`, false);
  const kept = again.getByRole('tree', { name: 'Chats', exact: true });
  await kept.getByRole('treeitem', { name: 'tools', expanded: false }).waitFor();
  assert.equal(await kept.getByRole('treeitem', { name: 'Frontier app', expanded: true }).count(), 1, 'a view opened on the Surface shuts what it last shut');
  await again.close();
});

test('with no runtime installed, or no worker paired, the new chat form is an icon, a heading and Check again, explaining nothing', {}, async () => {
  const page = await open('deck', undefined, 'window.installation.runtimes.length = 0');
  await page.getByRole('heading', { name: 'No runtime yet' }).waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 No chats yet', 'button New chat'], ['icon', 'h2 No runtime yet', 'button Check again']]);
  await shot(page, 'deck-no-runtime');
  await page.close();
  const unpaired = await open('deck', undefined, 'window.installation.workers.length = 0');
  await unpaired.getByRole('heading', { name: 'No worker yet' }).waitFor();
  assert.deepEqual(await emptyViews(unpaired), [['icon', 'h2 No chats yet', 'button New chat'], ['icon', 'h2 No worker yet', 'button Check again']]);
  await shot(unpaired, 'deck-no-worker');
  await unpaired.close();
});

test('the new chat form says its worker is offline, or its runtime has not reported from it, with nothing of what to do', {}, async () => {
  const offline = await open('deck', undefined, 'window.installation.workers.forEach((worker) => { worker.connected = false; })');
  await offline.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await offline.locator('frontier-session-start [data-part="readiness"] p').textContent()) === 'Laptop is offline.', 'the worker said to be offline');
  await offline.close();
  const unreported = await open('deck', undefined, 'window.installation.runtimes.forEach((runtime) => { runtime.reports = {}; })');
  await unreported.getByRole('heading', { name: 'New chat' }).waitFor();
  await eventually(async () => (await unreported.locator('frontier-session-start [data-part="readiness"] p').textContent()) === 'Claude Code has not reported from Laptop yet.', 'the runtime said not to have reported');
  await unreported.close();
});

test('a model setting\'s description is behind a question mark beside its label, not a caption under it', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByRole('combobox', { name: 'Model' }).click();
  await page.getByRole('option', { name: 'Opus 5.5' }).click();
  await page.getByLabel('Effort', { exact: true }).waitFor();
  assert.equal(await page.getByText('How hard the model thinks', { exact: false }).isVisible(), false, 'no caption shows');
  const about = page.getByRole('button', { name: 'About Effort' });
  assert.equal(await about.getAttribute('title'), 'How hard the model thinks before it answers.', 'it shows on hover');
  await about.click();
  await page.getByText('How hard the model thinks', { exact: false }).waitFor({ state: 'visible' });
  await shot(page, 'deck-setting-about');
  await page.close();
});

test('a chat keeps a reading column or fills the width, as the Surface last chose', {}, async () => {
  const page = await open('deck', { width: 1600, height: 800 });
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Explain the build');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('The build bundles each Interface on its own.')");
  await page.evaluate('window.finish()');
  await page.getByText('The build bundles each Interface on its own.').waitFor();
  const widths = () => page.evaluate<{ transcript: number; composer: number }>("({ transcript: document.querySelector('.transcript').getBoundingClientRect().width, composer: document.querySelector('.composer').getBoundingClientRect().width })");
  assert.ok((await widths()).transcript <= 860, 'a reading column at first');
  await shot(page, 'deck-width-column');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Full width' }).click();
  await eventually(async () => (await widths()).transcript > 1000 && (await widths()).composer > 1000, 'the transcript and composer to fill the width');
  assert.equal(await page.evaluate<string>("JSON.stringify(window.surfacePreferences.get('width'))"), '"fill"');
  await shot(page, 'deck-width-fill');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.locator('.list-pane [data-part="row"]').first().click();
  await page.getByText('The build bundles each Interface on its own.').waitFor();
  assert.ok((await widths()).transcript > 1000, 'the choice is remembered');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Reading width' }).click();
  await eventually(async () => (await widths()).transcript <= 860, 'the reading column again');
  await page.close();
});

test('the Chat panel works at its least width, a phone\'s: a chat starts, its composer fits the width, and the next prompt is sent from it', {}, async () => {
  const contributed = JSON.parse(readFileSync(join(root, 'contributions.json'), 'utf8')) as { surface: { panels: { id: string; minWidth: number; minHeight: number }[] } };
  const declared = contributed.surface.panels.find((panel) => panel.id === 'chat')!;
  assert.ok(declared.minWidth <= 320, `the Chat panel fits a phone, ${declared.minWidth} px is wider than the narrowest`);
  const page = await open('phone', { width: declared.minWidth, height: declared.minHeight });
  const overflowing = () => page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out = [...document.querySelectorAll('button, select, textarea, input, frontier-badge, h2')]
      .filter((element) => (element as HTMLElement).offsetParent !== null)
      .map((element) => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && (box.left < -0.5 || box.right > width + 0.5))
      .map(({ element, box }) => `${element.tagName.toLowerCase()} ${element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 30)} at ${Math.round(box.left)}..${Math.round(box.right)}`);
    return { width, scrolled: document.documentElement.scrollWidth > width + 0.5, out };
  });
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  assert.deepEqual(await overflowing(), { width: declared.minWidth, scrolled: false, out: [] }, 'the new chat form fits the width');
  await shot(page, 'phone-new-chat');
  await page.getByLabel('Prompt', { exact: true }).fill('Fix the flaky login test');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('[data-part="user"]', { hasText: 'Fix the flaky login test' }).waitFor();
  await page.evaluate("window.stream('The login test raced the redirect.')");
  await page.evaluate('window.finish()');
  await page.getByText('raced the redirect', { exact: false }).waitFor();
  assert.deepEqual(await overflowing(), { width: declared.minWidth, scrolled: false, out: [] }, 'the chat and its composer fit the width');
  await shot(page, 'phone-chat');
  await page.getByRole('textbox', { name: 'Prompt' }).fill('Run it again');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.locator('[data-part="user"]', { hasText: 'Run it again' }).waitFor();
  await page.close();
});

test('a chat pressed in Chats opens as a tab named by the chat; pressed again its tab comes forward; another chat and a new chat each get a tab', {}, async () => {
  const page = await open('deck', undefined, '', false);
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  assert.deepEqual(await tabs(page), [], 'the preset\'s Target starts empty');
  assert.equal(await page.locator('main').count(), 0, 'and the Chats panel is outside it');

  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  const asked = (await openedIn(page))[0]!;
  assert.match(asked.key, /^[0-9a-f]{32}$/, 'a new chat opens on a fresh id');
  assert.deepEqual({ panelId: asked.panelId, values: asked.values, title: asked.title }, { panelId: 'chat', values: { chat: asked.key, sessionId: '', new: true }, title: 'New chat' });
  assert.deepEqual(await tabs(page), [{ panelId: 'chat', key: asked.key, title: 'New chat', front: true }]);
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await eventually(async () => (await openedIn(page)).length === 2, 'New chat to be asked for again');
  assert.equal((await openedIn(page))[1]!.key, asked.key, 'a form not yet sent is opened again, rather than a second one beside it');
  assert.equal((await tabs(page)).length, 1);

  await startChat(page, 'Fix the flaky login test');
  const login = await chatIdOf(page, 'Fix the flaky login test');
  assert.equal(login, asked.key, 'the chat takes the id its tab was opened on');
  await eventually(async () => JSON.stringify(await tabs(page)) === JSON.stringify([{ panelId: 'chat', key: login, title: 'Fix the flaky login test', front: true }]), 'the tab to be named by the chat it started');
  await eventually(async () => JSON.stringify(await chatInstanceValues(page)) === JSON.stringify({ chat: login, sessionId: 'session-1', new: false }), 'the tab to declare its chat and the chat\'s session');
  await eventually(async () => (await page.locator('.list-pane [data-part="row"][aria-selected="true"] [data-part="title"]').textContent().catch(() => null)) === 'Fix the flaky login test', 'Chats to mark the chat in front');

  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await eventually(async () => (await tabs(page)).length === 2, 'a second new chat to get a tab of its own');
  await startChat(page, 'Explain the build');
  const build = await chatIdOf(page, 'Explain the build');
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => [tab.title, tab.front])) === JSON.stringify([['Fix the flaky login test', false], ['Explain the build', true]]), 'two tabs, each named by its chat');
  assert.equal(await page.locator('main frontier-list').count(), 0, 'a Chat panel shows one chat and no list');

  const entries = page.locator('.list-pane [data-part="row"]');
  assert.deepEqual(await entries.locator('[data-part="title"]').allTextContents(), ['Explain the build', 'Fix the flaky login test']);
  await entries.nth(1).click();
  await page.locator('.conversation-header h2', { hasText: 'Fix the flaky login test' }).waitFor();
  const pressed = (await openedIn(page)).at(-1)!;
  assert.deepEqual({ panelId: pressed.panelId, key: pressed.key, values: pressed.values, title: pressed.title, created: pressed.answer.value?.created },
    { panelId: 'chat', key: login, values: { chat: login, sessionId: 'session-1', new: false }, title: 'Fix the flaky login test', created: false }, 'a chat opens keyed by its id, naming its session, and titled with its name, and the tab already on it comes forward');
  assert.deepEqual((await tabs(page)).map((tab) => [tab.key, tab.front]), [[login, true], [build, false]]);
  await eventually(async () => (await entries.nth(1).getAttribute('aria-selected')) === 'true' && (await entries.nth(0).getAttribute('aria-selected')) === 'false', 'Chats to mark the chat whose tab is in front');
  await shot(page, 'deck-tabs');

  await page.evaluate("window.pressTab('Explain the build')");
  await page.locator('.conversation-header h2', { hasText: 'Explain the build' }).waitFor();
  await eventually(async () => (await entries.nth(0).getAttribute('aria-selected')) === 'true', 'Chats to follow the tab the person pressed');
  assert.equal(await page.locator('.conversation-header h2').count(), 1, 'each tab shows the chat it was opened on, and none switched');

  await page.locator('main').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  assert.deepEqual((await tabs(page)).map((tab) => [tab.title, tab.front]), [['Fix the flaky login test', false], ['Explain the build', false], ['New chat', true]], 'New chat pressed in a chat opens a tab, and the chat keeps its own');
  await page.evaluate("window.pressTab('Explain the build')");
  await page.locator('.conversation-header h2', { hasText: 'Explain the build' }).waitFor();
  await page.close();
});

test('a tab follows its chat\'s name, and one whose chat is removed closes itself, the tab before it coming forward', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await startChat(page, 'Explain the build');
  await page.evaluate("window.modalAnswers.push({ title: 'How the build works' })");
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.locator('.conversation-header h2', { hasText: 'How the build works' }).waitFor();
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => tab.title)) === JSON.stringify(['Fix the flaky login test', 'How the build works']), 'the tab to take the chat\'s new name');
  await eventually(async () => (await page.evaluate("[...window.installation.sessionMap.values()].map((session) => session.named)") as string[]).join() === 'Fix the flaky login test,How the build works', 'each chat\'s session to be named as its chat, the renamed one again');

  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Remove', exact: true }).click();
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => [tab.title, tab.front])) === JSON.stringify([['Fix the flaky login test', true]]), 'the removed chat\'s tab to close itself, and the other to come forward');
  assert.equal(await page.evaluate<number>('window.deck.closed.length'), 1, 'one tab closed itself');
  assert.deepEqual(await page.locator('.list-pane [data-part="row"] [data-part="title"]').allTextContents(), ['Fix the flaky login test']);
  await page.locator('.conversation-header h2', { hasText: 'Fix the flaky login test' }).waitFor();
  await page.close();
});

test('a new chat\'s form in a Target is cancelled by closing its tab, and a name the Deck could not keep is given again', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  assert.deepEqual((await tabs(page)).map((tab) => tab.title), ['Fix the flaky login test', 'New chat']);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => [tab.title, tab.front])) === JSON.stringify([['Fix the flaky login test', true]]), 'the form\'s tab to close itself');

  await page.evaluate('window.deck.titlesUnkept = 1');
  await page.evaluate("window.modalAnswers.push({ title: 'Login, fixed' })");
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.locator('.conversation-header h2', { hasText: 'Login, fixed' }).waitFor();
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => tab.title)) === JSON.stringify(['Login, fixed']), 'the tab to take the name once the Deck keeps it, tried again after it could not');
  await page.close();
});

test('a Chat panel a person placed outside every Target stays when its chat is removed, on no chat', {}, async () => {
  const page = await open('phone', { width: 900, height: 700 });
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('heading', { name: 'No chat open' }).waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 No chat open', 'button New chat']], 'on no chat it is an icon, a heading and New chat, explaining nothing');
  await shot(page, 'phone-no-chat');
  await page.getByRole('button', { name: 'New chat' }).click();
  await startChat(page, 'Fix the flaky login test');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Remove', exact: true }).click();
  await page.getByText('This chat no longer exists').waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 This chat no longer exists', 'button New chat']], 'its chat gone, its heading says so');
  assert.equal(await page.evaluate<number>('window.deck.closed.length'), 0, 'it did not close itself');
  assert.equal(await page.evaluate<number>("window.deck.instances.filter((instance) => instance.panelId === 'chat').length"), 1);
  await page.close();
});

test('in a single Target what is pressed takes the place of what shows, in the one panel there', {}, async () => {
  const page = await open('deck-single');
  await startChat(page, 'Fix the flaky login test');
  const login = await chatIdOf(page, 'Fix the flaky login test');
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  assert.deepEqual((await tabs(page)).map((tab) => tab.title), ['New chat'], 'the new chat\'s form took the chat\'s place');
  await startChat(page, 'Explain the build');
  const build = await chatIdOf(page, 'Explain the build');
  assert.deepEqual(await tabs(page), [{ panelId: 'chat', key: build, title: 'Explain the build', front: true }]);
  await page.locator('.list-pane [data-part="row"]').nth(1).click();
  await page.locator('.conversation-header h2', { hasText: 'Fix the flaky login test' }).waitFor();
  assert.deepEqual(await tabs(page), [{ panelId: 'chat', key: login, title: 'Fix the flaky login test', front: true }], 'the panel there was handed the key, the values and the title');
  assert.equal(await page.evaluate<number>("window.deck.instances.filter((instance) => instance.panelId === 'chat').length"), 1);
  assert.equal(await page.evaluate<string>("window.deck.instances.find((instance) => instance.panelId === 'chat').instanceId"), 'instance-2', 'and was not mounted again');
  await eventually(async () => (await page.locator('.list-pane [data-part="row"][aria-selected="true"] [data-part="title"]').textContent().catch(() => null)) === 'Fix the flaky login test', 'Chats to mark it');

  const sessionId = await page.evaluate<string>(`(async () => (await window.installation.store.getJson('chats/' + ${JSON.stringify(build)})).value.sessionId)()`);
  await page.evaluate(`window.setPanelValues({ chat: '', sessionId: ${JSON.stringify(sessionId)} })`);
  await page.locator('.conversation-header h2', { hasText: 'Explain the build' }).waitFor();
  await eventually(async () => JSON.stringify(await page.evaluate("window.deck.instances.find((instance) => instance.panelId === 'chat').values")) === JSON.stringify({ chat: build, sessionId, new: false }), 'a session set by its id to show as the chat that runs it, named so in the values with its session');
  await page.close();
});

test('on a Surface that cannot show the Chat panel, a chat opens in the compact one, each as its own tab', {}, async () => {
  const page = await open('deck-touch', { width: 820, height: 780 });
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  const asked = await openedIn(page);
  assert.deepEqual(asked.map((each) => [each.panelId, each.answer.ok, each.answer.unavailable ?? false]), [['chat', false, true], ['chat-compact', true, false]], 'Chat is asked for first, then the compact panel on the same key');
  assert.equal(asked[0]!.key, asked[1]!.key);
  await startChat(page, 'Check on the nightly build');
  await eventually(async () => JSON.stringify((await tabs(page)).map((tab) => [tab.panelId, tab.title])) === JSON.stringify([['chat-compact', 'Check on the nightly build']]), 'the compact tab to be named by its chat');
  await page.close();
});

test('with no Target in its Deck, a Chat panel a person placed shows what is chosen in it, in place', {}, async () => {
  const page = await open('compact', { width: 390, height: 780 });
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await startChat(page, 'Check on the nightly build');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  await page.locator('.list-pane [data-part="row"]').first().click();
  await page.locator('.conversation-header h2', { hasText: 'Check on the nightly build' }).waitFor();
  assert.deepEqual(await openedIn(page), [], 'a panel outside every Target opens nothing');
  assert.equal(await page.evaluate<number>('window.deck.instances.length'), 1);
  assert.deepEqual(await page.evaluate<string[]>('window.deck.titled.map((each) => each.title)'), ['', 'New chat', 'Check on the nightly build', '', 'Check on the nightly build'], 'its tab says what it shows, and its panel\'s title while it shows its list');
  await page.close();
});

test('in the compact panel every button of the composer is a finger\'s size both ways, and all of them fit its narrowest', {}, async () => {
  const page = await open('compact', { width: 390, height: 780 });
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  await page.locator('.list-pane').getByRole('button', { name: 'New chat' }).click();
  await page.getByLabel('Prompt', { exact: true }).fill('Check on the nightly build');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('The nightly build is')");
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const measured = await page.locator('.composer button').evaluateAll((buttons) => {
      const card = document.querySelector('.composer')!.getBoundingClientRect();
      const beside = [...document.querySelectorAll('.composer .status > *, .composer select')].map((each) => each.getBoundingClientRect());
      return buttons.map((button) => ({ name: button.getAttribute('aria-label') ?? button.textContent, box: button.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0)
        .map(({ name, box }) => ({
          name,
          small: box.width < 44 || box.height < 44,
          outside: box.left < card.left || box.right > card.right,
          covered: beside.some((other) => other.width > 0 && other.left < box.right && other.right > box.left && other.top < box.bottom && other.bottom > box.top),
        }));
    });
    assert.ok(measured.length >= 4, `the microphone, Attach, Stop and Send show: ${JSON.stringify(measured)}`);
    assert.deepEqual(measured.filter((each) => each.small || each.outside || each.covered), [], `at ${width} wide`);
  }
  await shot(page, 'compact-composer');
  await page.close();
});

// A chat started in the frontier project's own checkout on the Laptop, whose agent read and edited the login test.
async function chatInCheckout(page: Page): Promise<void> {
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await chooseProject(page, 'frontier');
  await page.getByLabel('Work in', { exact: true }).selectOption({ label: 'Its own checkout' });
  await page.getByLabel('Prompt', { exact: true }).fill('Fix the flaky login test');
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.locator('[data-part="user"]').first().waitFor();
  await page.evaluate("window.stream('Done.')");
  await page.evaluate('window.finish()');
  await page.locator('[data-part="tool"][data-kind="edit"] [data-part="location"]').first().waitFor();
}

const LOGIN_TEST = Array.from({ length: 40 }, (_, at) => `line ${at + 1} of the login test`).join('\n');
const FILES = `window.installation.files = ${JSON.stringify({ '/repo/test/login.test.ts': LOGIN_TEST, '/repo/docs/big.log': { text: 'the first mebibyte', sizeBytes: 3 * 1024 * 1024 }, '/repo/assets/logo.png': { text: null, sizeBytes: 2048 } })};`;
const fileTab = (page: Page) => page.locator('.file-view');
const editorOf = (page: Page) => page.locator('.file-view frontier-editor');
// The agent reads a file, naming it with the line it read from, or none.
const nameFile = (page: Page, path: string, line: number | null = null) => page.evaluate(`(() => { const session = [...window.installation.sessionMap.values()].at(-1); session.emit({ type: 'tool_call', callId: 'named-' + ${JSON.stringify(`${path}:${line}`)}, name: 'Read', input: {}, partial: false, toolKind: 'read', status: 'completed', locations: [{ path: ${JSON.stringify(path)}, line: ${JSON.stringify(line)} }], content: [], timestamp: Date.now() }); })()`);
// A person opens the last card that names the file at that line, if it is closed, and presses the file. The
// transcript draws its cards again, closed, when the conversation loads again from the agent as a turn ends, which can
// come between opening the card and pressing; the person then opens it again and presses.
const pressNamed = async (page: Page, path: string, line: number | null = null): Promise<void> => {
  const named = `[data-part="location"][title="${line === null ? path : `${path}:${line}`}"]`;
  await page.locator(named).first().waitFor({ state: 'attached' });
  for (let attempt = 1; ; attempt += 1) {
    const card = page.locator('[data-part="tool"]').filter({ has: page.locator(named) }).last();
    if ((await card.locator('details').first().getAttribute('open')) === null) await card.locator('summary').first().click();
    try {
      await card.locator(named).click({ timeout: 3000 });
      return;
    } catch (error) {
      if (attempt === 5) throw error;
    }
  }
};

test('a file the agent named opens, when pressed, read-only in a File tab beside the chat, at its line, named by its path in the directory the chat works in', {}, async () => {
  const page = await open('deck', undefined, FILES);
  await chatInCheckout(page);
  const sessionId = await page.evaluate<string>('[...window.installation.sessionMap.keys()].at(-1)');
  await nameFile(page, '/repo/test/login.test.ts', 12);
  await pressNamed(page, '/repo/test/login.test.ts', 12);
  await fileTab(page).waitFor();
  const opened = (await openedIn(page)).at(-1)!;
  assert.deepEqual({ panelId: opened.panelId, key: opened.key, values: opened.values, title: opened.title }, { panelId: 'file', key: `${sessionId}:test/login.test.ts`, values: { sessionId, path: 'test/login.test.ts', line: 12 }, title: 'test/login.test.ts' }, 'the File tab is keyed and named by the path relative to the session\'s directory, read from the absolute one the agent named');
  assert.deepEqual((await tabs(page)).map(({ panelId, title, front }) => `${panelId}:${title}:${front}`), [`chat:Fix the flaky login test:false`, 'file:test/login.test.ts:true'], 'it opens as a tab of the Target, beside the chat');
  await eventually(async () => (await editorOf(page).count()) === 1 && (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === LOGIN_TEST, 'the file to show');
  assert.deepEqual(await editorOf(page).evaluate((editor) => [editor.hasAttribute('readonly'), editor.getAttribute('line'), editor.getAttribute('path')]), [true, '12', 'test/login.test.ts'], 'read-only, at the line named, coloured by its path');
  assert.equal(await page.locator('.file-view textarea').evaluate((area) => (area as HTMLTextAreaElement).value.slice(0, (area as HTMLTextAreaElement).selectionStart).split('\n').length), 12, 'the cursor is on that line');
  assert.deepEqual(await page.evaluate<string[]>('window.installation.reads'), ['test/login.test.ts'], 'the file is read once, by its path in the session\'s directory');
  await shot(page, 'deck-file');

  await page.evaluate("window.pressTab('Fix the flaky login test')");
  await page.evaluate(`window.installation.files['/repo/test/login.test.ts'] = 'edited by the agent'`);
  await pressNamed(page, '/repo/test/login.test.ts');
  await eventually(async () => (await tabs(page)).find((tab) => tab.panelId === 'file')?.front === true, 'the File tab to come forward');
  assert.equal((await tabs(page)).length, 2, 'the same file pressed again brings its tab forward, with no second one');
  await eventually(async () => (await editorOf(page).getAttribute('line')) === null, 'the tab to take the line pressed: none');
  await eventually(async () => (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === 'edited by the agent', 'the file pressed again to be read again, as the agent left it');

  await page.evaluate(`window.installation.files['/repo/test/login.test.ts'] = 'rewritten'`);
  await page.locator('.file-view').getByRole('button', { name: 'Reload' }).click();
  await eventually(async () => (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === 'rewritten', 'Reload to read the file again');
  await page.close();
});

test('a file the agent named opens, when pressed, in the person\'s File Editor for it, at its line, by its path in the directory the chat works in, and one with no File Editor in a File tab of Chat\'s', {}, async () => {
  const page = await open('deck', undefined, `${FILES} window.deck.editors = ['.test.ts'];`);
  await chatInCheckout(page);
  const sessionId = await page.evaluate<string>('[...window.installation.sessionMap.keys()].at(-1)');
  const edited = () => page.evaluate<unknown[]>('window.deck.edited.splice(0)');
  const pressed = async (path: string, line: number | null): Promise<unknown[]> => {
    await nameFile(page, path, line);
    await pressNamed(page, path, line);
    await eventually(async () => (await page.evaluate<number>('window.deck.edited.length')) > 0, `${path} to open in its File Editor`);
    return edited();
  };
  const at = (line?: number) => [{ sessionId, path: 'test/login.test.ts', ...(line === undefined ? {} : { line }) }];
  assert.deepEqual(await pressed('/repo/test/login.test.ts', 12), at(12), 'an absolute path');
  assert.deepEqual(await pressed('test/login.test.ts', null), at(), 'a path relative to the directory, with no line');
  assert.deepEqual(await pressed('./docs/../test/login.test.ts:7:3', null), at(7), 'a line and a column at the path\'s end');
  assert.deepEqual(await pressed('/repo/test/login.test.ts#L9-L14', null), at(9), 'a range of lines at the path\'s end');
  await page.locator('[data-part="tool"][data-kind="edit"] [data-part="location"]').first().click();
  await eventually(async () => (await page.evaluate<number>('window.deck.edited.length')) > 0, 'the edit\'s file to open');
  assert.deepEqual(await edited(), at(13), 'the file an edit\'s diff names, at the line the edit changed');
  assert.deepEqual((await tabs(page)).map(({ panelId }) => panelId), ['chat'], 'no File tab of Chat\'s opens beside the File Editor');
  assert.equal(await page.evaluate<number>('window.toasts.length'), 0);

  await nameFile(page, '/repo/docs/big.log', 1);
  await pressNamed(page, '/repo/docs/big.log', 1);
  await fileTab(page).getByText('Shows the first 1 MB of 3 MB.').waitFor();
  assert.deepEqual((await tabs(page)).map(({ panelId, title }) => `${panelId}:${title}`), ['chat:Fix the flaky login test', 'file:docs/big.log'], 'a file no File Editor opens shows in Chat\'s own');
  await page.evaluate("window.pressTab('Fix the flaky login test')");
  await nameFile(page, '/elsewhere/other.test.ts', 3);
  await pressNamed(page, '/elsewhere/other.test.ts', 3);
  await fileTab(page).getByRole('heading', { name: 'This file is outside the directory the session works in' }).waitFor();
  assert.deepEqual(await edited(), [], 'a file outside the directory is asked of no File Editor');
  await page.close();
});

test('a file that is gone, in a directory gone with it, is said where it was pressed, with no tab opened', {}, async () => {
  const page = await open('deck', undefined, `${FILES} window.deck.editors = ['.test.ts'];`);
  await chatInCheckout(page);
  await nameFile(page, '/repo/gone/old.test.ts', 4);
  await pressNamed(page, '/repo/gone/old.test.ts', 4);
  assert.deepEqual(await toasted(page), { text: '“old.test.ts” was not opened. Nothing is at gone/old.test.ts.', tone: 'danger', priority: 'high' });
  assert.deepEqual((await tabs(page)).map(({ panelId }) => panelId), ['chat']);
  await shot(page, 'deck-file-gone');
  await page.close();
});

test('a File tab says where a file cannot be shown: outside the session\'s directory, cut at its first mebibyte, or not text; a Deck with no Target says why nothing opened; and an ended chat\'s files still open', {}, async () => {
  const page = await open('deck', undefined, FILES);
  await chatInCheckout(page);
  await nameFile(page, '/etc/hosts');
  await pressNamed(page, '/etc/hosts');
  await page.locator('.file-view').getByText('This file is outside the directory the session works in').waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 This file is outside the directory the session works in']], 'an icon and a heading, explaining nothing');
  assert.equal((await tabs(page)).at(-1)?.title, '/etc/hosts', 'a file outside the session\'s directory is named by the path the agent gave');
  assert.equal(await editorOf(page).count(), 0);
  assert.equal(await page.locator('.file-view').getByRole('button', { name: 'Reload' }).count(), 0, 'a file outside the session\'s directory offers nothing to read again');
  await shot(page, 'deck-file-outside');

  await page.evaluate("window.pressTab('Fix the flaky login test')");
  await nameFile(page, '/repo/docs/big.log');
  await pressNamed(page, '/repo/docs/big.log');
  await page.locator('.file-view').getByText('Shows the first 1 MB of 3 MB.').waitFor();
  assert.equal(await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value), 'the first mebibyte');

  await page.evaluate("window.pressTab('Fix the flaky login test')");
  await nameFile(page, '/repo/assets/logo.png');
  await pressNamed(page, '/repo/assets/logo.png');
  await page.locator('.file-view').getByText('This file is not text').waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 This file is not text']]);
  await said(page, 'a file that is not text');

  await page.evaluate("window.pressTab('Fix the flaky login test')");
  await page.evaluate('window.deck.mode = null');
  await pressNamed(page, '/repo/test/login.test.ts');
  assert.deepEqual(await toasted(page), { text: '“login.test.ts” was not opened. This Deck has no Target for Chat to open in.', tone: 'danger' });

  await page.evaluate("window.deck.mode = 'multi'");
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'End', exact: true }).click();
  await page.getByText('Its agent is stopped, and its files stay where it worked.', { exact: false }).waitFor();
  await page.evaluate(`window.installation.files['/repo/test/login.test.ts'] = 'as the ended session left it'`);
  await pressNamed(page, '/repo/test/login.test.ts');
  await eventually(async () => (await tabs(page)).find((tab) => tab.title === 'test/login.test.ts')?.front === true, 'the file\'s tab to open in front');
  await eventually(async () => (await editorOf(page).count()) === 1 && (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === 'as the ended session left it', 'a released chat\'s file read through the session it last ran on');
  assert.equal(await page.evaluate<number>('window.toasts.length'), 0, 'nothing is said of a file that opened');
  await page.evaluate('window.installation.endedSessions.clear()');
  await fileTab(page).getByRole('button', { name: 'Reload' }).click();
  await fileTab(page).getByText('This session was deleted').waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 This session was deleted']]);
  await said(page, 'a file of a deleted session');
  await page.evaluate("window.pressTab('Fix the flaky login test')");
  assert.deepEqual(await page.locator('.notices [role="status"] strong').allTextContents(), ['Ended'], 'that the chat is ended goes on, so it stays in the chat');
  await page.close();
});

test('an act of the chat that did not come about is said in a toast that names it, why, and whether trying again can work, with no notice in the chat; a choice not taken gives way to the one in use', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  await eventually(async () => (await page.getByLabel('Mode', { exact: true }).count()) === 1, 'the modes');
  // What a method of the chat's session, or of the store, answers from here on.
  const answers = (of: 'session' | 'store', method: string, answer: Record<string, unknown>) => page.evaluate(`(${of === 'store' ? 'window.installation.store' : "window.installation.sessionMap.get('session-1')"}).${method} = async () => (${JSON.stringify({ ok: false, ...answer })})`);
  const restored = (of: 'session' | 'store', method: string) => page.evaluate(`delete (${of === 'store' ? 'window.installation.store' : "window.installation.sessionMap.get('session-1')"}).${method}`);
  const more = async (item: string) => {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  };
  const model = page.getByRole('combobox', { name: 'Model' });
  const choose = async (name: string) => {
    await model.click();
    await page.keyboard.type(name);
    await page.keyboard.press('Enter');
  };

  await answers('session', 'setModel', { unavailable: true, message: 'No model changes.' });
  await choose('opus');
  assert.deepEqual(await toasted(page), { text: 'The model was not changed. This agent does not change its model during a session.', tone: 'danger' });
  await eventually(async () => (await model.inputValue()) === "Agent's default", 'the picker to show the model in use');
  await restored('session', 'setModel');
  await choose('opus');
  await page.getByLabel('Effort', { exact: true }).waitFor();
  const effort = await page.getByLabel('Effort', { exact: true }).inputValue();
  await answers('session', 'setModel', { retriable: false, message: 'the agent refused that effort' });
  await page.getByLabel('Effort', { exact: true }).selectOption('high');
  assert.deepEqual(await toasted(page), { text: 'Effort was not changed. The agent refused that effort.', tone: 'danger', priority: 'high' });
  assert.equal(await page.getByLabel('Effort', { exact: true }).inputValue(), effort, 'the setting in use shows');
  await answers('session', 'setMode', { retriable: true, message: 'the worker did not answer' });
  await page.getByLabel('Mode', { exact: true }).selectOption('plan');
  assert.deepEqual(await toasted(page), { text: 'The mode was not changed. The worker did not answer. Trying again can work.', tone: 'danger' });
  assert.equal(await page.getByLabel('Mode', { exact: true }).inputValue(), 'default', 'the mode in use shows');

  await page.getByLabel('Prompt', { exact: true }).fill('Run the suite');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('And the linter');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.getByText('Prompt queued').waitFor();
  await answers('session', 'cancel', { retriable: true, message: 'the worker did not answer' });
  await page.getByRole('button', { name: 'Cancel queued prompt' }).click();
  assert.deepEqual(await toasted(page), { text: 'The queued prompt was not canceled. The worker did not answer. Trying again can work.', tone: 'danger' });
  assert.equal(await page.getByText('Prompt queued').isVisible(), true, 'it is still queued');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.deepEqual(await toasted(page), { text: 'The turn was not stopped. The worker did not answer. Trying again can work.', tone: 'danger' });
  await restored('session', 'cancel');
  await page.getByRole('button', { name: 'Cancel queued prompt' }).click();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await eventually(async () => !(await page.getByRole('button', { name: 'Stop', exact: true }).isVisible()), 'the turn to stop');

  await answers('store', 'putJsonEntry', { retriable: true, message: 'Another change to this chat was being saved at the same moment.' });
  await page.evaluate("window.modalAnswers.push({ title: 'The login test' })");
  await more('Rename');
  assert.deepEqual(await toasted(page), { text: '“Fix the flaky login test” was not renamed. Another change to this chat was being saved at the same moment. Trying again can work.', tone: 'danger' }, 'a retriable reason says that trying again can work, as Frontier\'s own toasts do, and tells no one to');
  await answers('store', 'putJsonEntry', { retriable: true, message: 'The store was busy, and trying again can work.' });
  await page.evaluate("window.modalAnswers.push({ title: 'The login test' })");
  await more('Rename');
  assert.deepEqual(await toasted(page), { text: '“Fix the flaky login test” was not renamed. The store was busy, and trying again can work.', tone: 'danger' }, 'a reason that says so already is not told twice');
  await restored('store', 'putJsonEntry');
  const ending = (answer: Record<string, unknown> | null) => page.evaluate(`window.installation.endFailure = ${JSON.stringify(answer)}`);
  await ending({ ok: false, retriable: true, message: 'The worker refused to stop the agent.' });
  await more('End');
  assert.deepEqual(await toasted(page), { text: '“Fix the flaky login test” was not ended. The worker refused to stop the agent. Trying again can work.', tone: 'danger' });
  await ending({ ok: false, retriable: false, message: 'This session is another Application\'s.' });
  await more('Remove');
  assert.deepEqual(await toasted(page), { text: '“Fix the flaky login test” was not removed. This session is another Application\'s.', tone: 'danger', priority: 'high' });
  await ending(null);
  await more('End');
  await page.getByText('Its agent is stopped, and its files stay where it worked.', { exact: false }).waitFor();
  await page.evaluate("window.installation.host = { methods: {} }");
  await page.locator('.notices').getByRole('button', { name: 'Resume' }).click();
  assert.deepEqual(await toasted(page), { text: '“Fix the flaky login test” was not resumed. No such method.', tone: 'danger' });
  await page.close();
});

test('on a Frontier with no File Editors, a File tab whose session\'s directory the worker refuses says why in the platform\'s words, not that the file is outside it, and reads it once the worker answers again', {}, async () => {
  const page = await open('deck', undefined, `${FILES} window.deck.editors = null;`);
  await chatInCheckout(page);
  await page.evaluate("window.installation.filesUnreachable = 'The directory /repo is gone from Laptop.'");
  await nameFile(page, '/repo/test/login.test.ts');
  await pressNamed(page, '/repo/test/login.test.ts');
  await fileTab(page).getByText('The directory /repo is gone from Laptop.').waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 The file was not read', 'p The directory /repo is gone from Laptop.']], 'its heading says it was not read, and the platform\'s words why');
  assert.equal(await fileTab(page).getByText('This file is outside the directory the session works in').count(), 0, 'a directory the worker answers nothing of is not said to hold the file outside it');
  await shot(page, 'deck-file-unreachable');
  await page.evaluate('window.installation.filesUnreachable = null');
  await fileTab(page).getByRole('button', { name: 'Reload' }).click();
  await eventually(async () => (await editorOf(page).count()) === 1 && (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === LOGIN_TEST, 'the file read once the worker answers');
  await page.close();
});

test('in a chat with no project, a file the agent wrote in its folder of its own opens, and one outside that folder says so', {}, async () => {
  const page = await open('deck', undefined, `${FILES} window.installation.files['/home/me/.frontier/workspaces/session-1/notes.md'] = 'first\\nsecond\\nthird';`);
  await startChat(page, 'Look around');
  await pressNamed(page, '/repo/test/login.test.ts');
  await page.locator('.file-view').getByText('This file is outside the directory the session works in').waitFor();
  assert.equal((await tabs(page)).at(-1)?.title, '/repo/test/login.test.ts');
  await said(page, 'a file outside the folder of a chat with no project');
  await page.evaluate("window.pressTab('Look around')");
  await nameFile(page, '/home/me/.frontier/workspaces/session-1/notes.md', 2);
  await pressNamed(page, '/home/me/.frontier/workspaces/session-1/notes.md', 2);
  await eventually(async () => (await tabs(page)).at(-1)?.title === 'notes.md', 'the File tab named by the path in the chat\'s folder');
  await eventually(async () => (await editorOf(page).count()) === 1 && (await editorOf(page).evaluate((editor) => (editor as HTMLElement & { value: string }).value)) === 'first\nsecond\nthird', 'the file in the chat\'s folder to show');
  assert.equal(await editorOf(page).getAttribute('line'), '2');
  await page.close();
});

test('real-time talk: the toggle beside Attach listens, sends what is said once it settles, speaks the reply without its code to its last word though the agent writes no more, and speaking over it cancels the turn and sends the new words', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Fix the flaky login test');
  const toggle = page.getByRole('button', { name: 'Talk in real time' });
  assert.deepEqual(await page.locator('.composer frontier-row button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent)).then((labels) => labels.slice(-4)), ['Talk in real time', 'Attach files', 'Stop', 'Send'], 'the toggle sits beside Attach');
  await toggle.click();
  const stopTalking = page.getByRole('button', { name: 'Stop talking in real time' });
  await stopTalking.waitFor();
  assert.equal(await stopTalking.getAttribute('aria-pressed'), 'true');
  await page.locator('.realtime-status', { hasText: 'Listening' }).waitFor();

  await page.evaluate("window.speech.hear({ kind: 'speech-started', atMs: 0 }, { kind: 'partial', utteranceId: 'u1', text: 'now run the' })");
  await page.locator('.realtime-status', { hasText: 'Hearing you' }).waitFor();
  await page.locator('.realtime-status q', { hasText: 'now run the' }).waitFor();
  await shot(page, 'realtime-hearing');
  await page.evaluate("window.speech.hear({ kind: 'final', utteranceId: 'u1', text: 'Now run the whole suite.', startMs: 0, endMs: 900, words: null })");
  await page.locator('[data-part="user"]', { hasText: 'Now run the whole suite.' }).waitFor();
  await page.locator('.realtime-status', { hasText: 'The agent is answering' }).waitFor();

  await page.evaluate("window.stream('The suite passed. Here is the run:\\n```\\nnpm test\\n```\\nAll **green**.')");
  await eventually(async () => (await page.evaluate<number>('window.speech.utterances.length')) === 1, 'the reply to be spoken');
  const reply = 'The suite passed. Here is the run:\nAll green. ';
  await eventually(async () => (await page.evaluate<string[]>('window.speech.utterances[0].flushed')).includes(reply), 'the last sentence to be spoken while the turn still runs');
  await page.evaluate("window.speech.utterance(0, { kind: 'started' })");
  await page.locator('.realtime-status', { hasText: 'Speaking; talk to interrupt' }).waitFor();
  await shot(page, 'realtime-speaking');

  await page.evaluate("window.speech.hear({ kind: 'speech-started', atMs: 4000 })");
  await page.evaluate("window.speech.utterance(0, { kind: 'ended', reason: 'interrupted', spokenText: 'The suite', playedMs: 500 })");
  await page.evaluate("window.speech.hear({ kind: 'final', utteranceId: 'u2', text: 'Stop, commit it instead.', startMs: 4000, endMs: 5200, words: null })");
  await page.locator('[data-part="user"]', { hasText: 'Stop, commit it instead.' }).waitFor();
  assert.equal(await page.evaluate<number>("window.installation.sessionMap.get('session-1').canceled.length"), 1, 'the turn the person spoke over is cancelled');
  assert.equal(await page.evaluate<boolean>('window.speech.utterances[0].cancelled'), true);
  assert.equal(await page.evaluate<string>("window.speech.utterances[0].written.join('')"), reply, 'the reply is spoken word by word without its code block, and nothing after the person spoke over it');

  const [typed, first, second] = await promptsSent(page, 'session-1');
  assert.deepEqual(typed, ['Fix the flaky login test'], 'a typed prompt tells the agent nothing of real time');
  assert.deepEqual([first!.length, second!.length], [1, 1], 'a spoken turn is one part, which the agent reports as one turn');
  assert.match(first![0]!, /^Now run the whole suite\.\n\n<system-reminder>\nReal-time voice turn:[^]*\n1\. Reply at once\.[^]*<\/system-reminder>$/, 'the first spoken turn carries the rules');
  assert.match(second![0]!, /^Stop, commit it instead\.\n\n<system-reminder>\nReal-time voice turn: [^\n]*\n<\/system-reminder>$/, 'a later one carries the marker alone');
  const given = ['Fix the flaky login test', 'Now run the whole suite.', 'Stop, commit it instead.'];
  assert.deepEqual(await promptsDrawn(page), given, 'live, each prompt is drawn as the person gave it');
  const before = await replaysOf(page, 'session-1');
  await page.evaluate("window.stream('Committed.')");
  await page.evaluate('window.finish()');
  await replayedAfter(page, 'session-1', before);
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.deepEqual(await promptsDrawn(page), given, 'and so it is once the conversation is loaded again');
  assert.equal(((await page.locator('frontier-transcript').textContent()) ?? '').includes('system-reminder'), false);

  await stopTalking.click();
  await toggle.waitFor();
  assert.equal(await page.evaluate<boolean>('window.speech.listening[0].cancelled'), true, 'the microphone is let go');
  assert.equal(await page.locator('.realtime-status').isVisible(), false);
  await page.close();
});

test('real-time talk with no transcriber placed says why, and the toggle stays off', {}, async () => {
  const page = await open('deck');
  await startChat(page, 'Hello');
  await page.evaluate("window.speech.liveAnswer = { ok: false, unavailable: true, message: 'No Speech Transcriber is placed. Place it in the Speech tab of Settings, on a Workstation.' }");
  await page.getByRole('button', { name: 'Talk in real time' }).click();
  await page.getByText('Real-time talk cannot listen: No Speech Transcriber is placed. Place it in the Speech tab of Settings, on a Workstation.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Talk in real time' }).getAttribute('aria-pressed'), 'false');
  await shot(page, 'realtime-unavailable');
  await page.evaluate('window.speech.liveAnswer = null');
  await page.close();
});

test('a conversation with nothing in it yet is an icon and a heading over the composer, explaining nothing', {}, async () => {
  const page = await open('deck', undefined, "window.installation.context({}).sessions.create({ runtimeId: 'github.com/frontierengineer/application-claude-code', workerId: 'w1', name: 'Of no chat' })", false);
  await page.locator('.list-pane').getByRole('treeitem', { name: 'Of no chat', exact: true }).click();
  await page.getByRole('heading', { name: 'Nothing here yet' }).waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 Nothing here yet']]);
  await shot(page, 'deck-conversation-empty');
  await page.close();
});

test('a File panel placed with no file chosen is an icon and a heading, explaining nothing', {}, async () => {
  const page = await open('file', { width: 600, height: 400 });
  await page.getByRole('heading', { name: 'No file chosen' }).waitFor();
  assert.deepEqual(await emptyViews(page), [['icon', 'h2 No file chosen']]);
  assert.equal(await page.locator('.file-header').count(), 0, 'with no file chosen there is no path to name above it');
  await shot(page, 'file-nothing');
  await page.close();
});

test('a public session no chat runs is told of real time too: the rules with the first turn spoken to it here, the marker with the next', {}, async () => {
  const page = await open('deck', undefined, "window.installation.context({}).sessions.create({ runtimeId: 'github.com/frontierengineer/application-claude-code', workerId: 'w1', name: 'Of no chat' })", false);
  await page.locator('.list-pane').getByRole('treeitem', { name: 'Of no chat', exact: true }).click();
  await page.getByRole('button', { name: 'Talk in real time' }).click();
  await page.locator('.realtime-status', { hasText: 'Listening' }).waitFor();
  await speak(page, 'u1', 'What are you doing?');
  await page.locator('[data-part="user"]', { hasText: 'What are you doing?' }).waitFor();
  await page.evaluate("window.stream('Nothing yet.')");
  await page.evaluate('window.finish()');
  await speak(page, 'u2', 'Then start.');
  await page.locator('[data-part="user"]', { hasText: 'Then start.' }).waitFor();
  const sent = await promptsSent(page, 'session-1');
  assert.deepEqual(sent.map((prompt) => [prompt.length, prompt[0]!.split('\n\n<system-reminder>')[0], prompt[0]!.includes('1. Reply at once.')]), [[1, 'What are you doing?', true], [1, 'Then start.', false]]);
  assert.deepEqual(await promptsDrawn(page), ['What are you doing?', 'Then start.']);
  await page.close();
});

test('the context used is drawn once the agent reports one, kept through a turn it reports as zero and through each reload, and lowered by a real report', {}, async () => {
  const page = await open('deck');
  // Every usage line drawn from here on, however briefly.
  await page.evaluate("window.lines = []; new MutationObserver(() => { for (const line of document.querySelectorAll('[data-part=\"usage\"]')) if (window.lines.at(-1) !== line.textContent) window.lines.push(line.textContent); }).observe(document.body, { childList: true, subtree: true, characterData: true })");
  const usage = page.locator('[data-part="usage"]');
  const turn = async (prompt: string, contextUsed: number) => {
    const before = await replaysOf(page, 'session-1').catch(() => 0);
    if (prompt !== '') {
      await page.getByLabel('Prompt', { exact: true }).fill(prompt);
      await page.getByLabel('Prompt', { exact: true }).press('Enter');
    }
    await page.locator('.composer .status', { hasText: 'Running' }).waitFor();
    await page.evaluate("window.stream('Done.')");
    await page.evaluate(`window.finish(${contextUsed})`);
    await replayedAfter(page, 'session-1', before);
    await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  };
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Fix the flaky login test');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await turn('', 0);
  assert.equal(await usage.count(), 0, 'no context is known yet, so none is drawn');
  await turn('Go on', 48_000);
  assert.equal(await usage.textContent(), 'Context 48k of 200k tokens · 0.02 USD', 'the conversation loaded again keeps what the turn reported');
  await turn('And on', 0);
  assert.equal(await usage.textContent(), 'Context 48k of 200k tokens · 0.03 USD', 'a turn reported as zero changes the cost alone');
  await shot(page, 'deck-context-kept');
  await turn('Once more', 9_000);
  assert.equal(await usage.textContent(), 'Context 9k of 200k tokens · 0.04 USD', 'a compacted conversation shows its smaller context');
  assert.deepEqual(await page.evaluate<string[]>('window.lines'), ['Context 48k of 200k tokens · 0.02 USD', 'Context 48k of 200k tokens · 0.03 USD', 'Context 9k of 200k tokens · 0.04 USD'], 'and no other line was ever drawn');
  await page.close();
});

const USAGE = 'frontier-transcript [data-part="usage"]';
const drawnFrame = (page: Page) => page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
const recorded = (page: Page, chatId: string) => page.evaluate<{ usage?: { contextUsed: number; costAmount: number } | null }>(`window.installation.store.peek(${JSON.stringify(`chats/${chatId}`)})`);

// A chat as Frontier finds it when it starts again: its record alone, its agent not running.
const ended = (id: string, extra: Record<string, unknown>) => `window.installation.store.seed('chats/${id}', ${JSON.stringify({
  id, title: `Chat ${id}`, runtimeId: 'github.com/frontierengineer/application-claude-code', workerId: 'w1', project: null, model: null, agentDefinitionId: null,
  sessionId: null, agentSessionId: `agent-${id}`, createdAt: 1, lastPromptAt: 2, releasedAt: 3, ...extra,
})});`;

test('a chat reopened, as after Frontier restarts, shows its last context and cost at once and keeps them as it resumes; one recorded without them, or of another conversation, shows none', {}, async () => {
  const usage = { agentSessionId: 'agent-kept', contextUsed: 48_000, contextWindow: 200_000, costAmount: 0.2, costCurrency: 'USD' };
  const page = await open('compact', undefined, `${ended('kept', { usage })}${ended('old', {})}${ended('left', { usage: { ...usage, agentSessionId: 'agent-before' } })}`);
  const choose = async (id: string) => {
    await page.getByRole('treeitem', { name: `Chat ${id}`, exact: true }).click();
    await page.getByRole('heading', { name: `Chat ${id}` }).waitFor();
    await drawnFrame(page);
  };
  for (const id of ['old', 'left']) {
    await choose(id);
    assert.equal(await page.locator(USAGE).count(), 0, id);
    await page.getByRole('button', { name: 'Back to chats' }).click();
  }
  await choose('kept');
  assert.equal(await page.locator(USAGE).textContent(), 'Context 48k of 200k tokens · 0.2 USD', 'before its agent runs');
  await shot(page, 'compact-context-reopened');
  await page.getByLabel('Prompt', { exact: true }).fill('Carry on');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.locator('.composer .status', { hasText: 'Running' }).waitFor();
  assert.equal(await page.locator(USAGE).textContent(), 'Context 48k of 200k tokens · 0.2 USD', 'while its first turn runs');
  await page.evaluate("window.stream('Done.')");
  await page.evaluate('window.finish(0)');
  await eventually(async () => (await page.locator(USAGE).textContent()) === 'Context 48k of 200k tokens · 0.01 USD', 'a turn reported as zero to change the cost alone');
  await eventually(async () => (await recorded(page, 'kept')).usage?.costAmount === 0.01, 'the record to keep it');
  assert.equal((await recorded(page, 'kept')).usage?.contextUsed, 48_000);
  await page.close();
});

test('two Surfaces on one chat show the same context: one opened later from the record, both as it changes, and neither once the conversation starts afresh', {}, async () => {
  const page = await open('deck');
  await page.getByRole('heading', { name: 'New chat' }).waitFor();
  await page.getByLabel('Prompt', { exact: true }).fill('Fix the flaky login test');
  await page.getByLabel('Prompt', { exact: true }).press('Enter');
  await page.locator('.composer .status', { hasText: 'Running' }).waitFor();
  await page.evaluate("window.stream('Done.')");
  await page.evaluate('window.finish(48_000)');
  const chatId = await chatIdOf(page, 'Fix the flaky login test');
  await eventually(async () => (await recorded(page, chatId)).usage?.contextUsed === 48_000, 'the Host to keep what the turn used');
  // The second opens while a turn runs, so no history can be loaded and nothing has been streamed to it.
  const first = page.locator('main.main').first();
  const prompt = async (text: string) => {
    await first.locator('.composer textarea').fill(text);
    await first.locator('.composer textarea').press('Enter');
    await eventually(async () => ((await first.locator('.composer .status').textContent()) ?? '').startsWith('Running'), 'the turn to run');
  };
  await prompt('Go on');
  await page.evaluate(`window.mountView('phone', { chat: ${JSON.stringify(chatId)} })`);
  const lines = () => page.locator(USAGE).allTextContents();
  const both = (line: string) => eventually(async () => JSON.stringify(await lines()) === JSON.stringify([line, line]), `both to show ${line}`);
  await both('Context 48k of 200k tokens · 0.01 USD');
  await page.evaluate('window.finish(9_000)');
  await both('Context 9k of 200k tokens · 0.02 USD');

  await prompt('/clear');
  await eventually(async () => (await lines()).length === 0, 'neither to show a context of the conversation cleared');
  await page.evaluate('window.finish(null)');
  await eventually(async () => (await recorded(page, chatId)).usage === null, 'the record to forget it');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(await lines(), [], 'nor once the conversation is loaded again');
  await prompt('Now the next thing');
  await page.evaluate('window.finish(3_000)');
  await both('Context 3k of 200k tokens · 0.04 USD');
  await page.close();
});

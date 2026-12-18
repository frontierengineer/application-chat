import type { PanelContext, PanelValues, WorkspaceFile, WorkspaceFiles } from '../../../application';
import { type FileShown, fileOfFields, fileTitle } from '../link.ts';
import { text } from '../text.ts';
import { ds, h, icon, info } from './dom.ts';
import { bytes } from './format.ts';
import { css } from './styles.ts';

// What the File panel shows of its file: it read, or why it shows none.
type Shown =
  | { kind: 'reading' }
  | { kind: 'read'; file: WorkspaceFile }
  | { kind: 'none'; reason: 'nothing' | 'outside' | 'not_text' | 'session_gone' }
  | { kind: 'failed'; message: string };

// A path the agent named that did not resolve to one in the session's directory when it was opened, refused, is outside
// that directory only where the session's files answer for the directory itself; where they do not, the refusal is
// the worker's, such as the directory gone from it, and is said in the platform's words.
async function answers(files: WorkspaceFiles): Promise<boolean> {
  return (await files.list({ path: '' })).ok;
}

// A file of the directory a chat's session works in, its worktree or its own folder, read-only, at the line the agent
// named: what Chat opens when a file in a transcript is pressed. A released session's files are read as well.
export class FileView {
  private readonly context: PanelContext;
  private readonly root = h('div', { class: 'file-view' });
  private readonly editor = ds('frontier-editor', { readonly: true });
  private file: FileShown | null;
  private shown: Shown = { kind: 'reading' };
  private asked = 0;

  constructor(context: PanelContext) {
    this.context = context;
    this.file = fileOfFields(context.instance.values());
  }

  private readonly t = (token: string, values: Record<string, string | number> = {}): string => text(this.context, token, values);

  start(): void {
    document.documentElement.lang = this.context.currentSurface.language();
    document.body.append(h('style', {}, css), this.root);
    this.context.instance.onValuesChanged((values) => this.follow(values));
    this.name();
    void this.read(true);
  }

  // A file pressed again is read again, as the agent may have changed it since.
  private follow(values: PanelValues): void {
    const next = fileOfFields(values);
    const renamed = next?.path !== this.file?.path;
    this.file = next;
    if (renamed) this.name();
    void this.read(renamed);
  }

  // A tab a person placed is named by its file as one Chat opened is.
  private name(): void {
    if (this.file !== null) void this.context.panel.setTitle(fileTitle(this.file.path));
  }

  // What shows stays until the file is read again, unless it is another file.
  private async read(another: boolean): Promise<void> {
    this.asked += 1;
    const asked = this.asked;
    const file = this.file;
    if (another || this.shown.kind !== 'read') {
      this.shown = { kind: 'reading' };
      this.draw();
    }
    const shown = await this.readOf(file);
    if (asked !== this.asked) return;
    this.shown = shown;
    this.draw();
  }

  private async readOf(file: FileShown | null): Promise<Shown> {
    if (file === null) return { kind: 'none', reason: 'nothing' };
    const session = await this.context.sessions.get(file.sessionId);
    if (!session.ok) return session.unavailable || session.retriable ? { kind: 'failed', message: session.message } : { kind: 'none', reason: 'session_gone' };
    const files = session.value.files;
    const read = await files.read({ path: file.path });
    if (read.ok) return read.value.text === null ? { kind: 'none', reason: 'not_text' } : { kind: 'read', file: read.value };
    if (!read.unavailable && !read.retriable && file.path.startsWith('/') && await answers(files)) return { kind: 'none', reason: 'outside' };
    return { kind: 'failed', message: read.message };
  }

  private placeLine(): void {
    const line = this.file?.line ?? null;
    if (line === null) this.editor.removeAttribute('line');
    else this.editor.setAttribute('line', String(line));
  }

  private draw(): void {
    const t = this.t;
    const path = this.file?.path ?? '';
    const shown = this.shown;
    const reload = h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small', ...info(t('file.reload'), t('info.reload_file')), onclick: () => void this.read(false) }, icon('reload'), t('file.reload'));
    const header = ds('frontier-row', { padding: '2', gap: '2', class: 'file-header' },
      h('code', { class: 'file-path', title: path }, path),
      ds('frontier-spacer'),
      this.file === null || (shown.kind === 'none' && shown.reason === 'outside') ? null : reload,
    );
    let body: HTMLElement;
    if (shown.kind === 'read') {
      this.editor.setAttribute('path', shown.file.path);
      this.editor.setAttribute('label', shown.file.path);
      for (const [name, value] of Object.entries(info(shown.file.path, t('info.file')))) this.editor.setAttribute(name, value);
      this.placeLine();
      (this.editor as HTMLElement & { value: string }).value = shown.file.text ?? '';
      const cut = shown.file.truncatedAt === null ? null
        : h('p', { role: 'status', 'data-tone': 'info', class: 'file-cut' }, t('file.cut', { shown: bytes(shown.file.truncatedAt, this.context.currentSurface.language()), size: bytes(shown.file.sizeBytes, this.context.currentSurface.language()) }));
      body = ds('frontier-stack', { fill: true, gap: '0' }, cut, this.editor);
    } else if (shown.kind === 'reading') {
      body = h('p', { role: 'status', 'aria-busy': 'true', class: 'file-message' }, t('file.reading'));
    } else {
      const said = shown.kind === 'failed' ? shown.message : t(`file.${shown.reason}`);
      body = ds('frontier-stack', { fill: true, justify: 'center' }, ds('frontier-empty', {}, h('p', {}, said)));
    }
    this.root.replaceChildren(ds('frontier-stack', { fill: true, gap: '0' }, header, body));
  }
}

export function mountFile(context: PanelContext): void {
  new FileView(context).start();
}

import type { PanelContext, PanelValues, WorkspaceFile } from '../../../application';
import { type FileShown, fileOfFields, fileTitle, placeOf, refusedItsFiles } from '../link.ts';
import { sentence, text } from '../text.ts';
import { ds, h, icon, info } from './dom.ts';
import { bytes } from './format.ts';
import { css } from './styles.ts';

// What the File panel shows of its file: it read, or why it shows none.
type Shown =
  | { kind: 'reading' }
  | { kind: 'read'; file: WorkspaceFile }
  | { kind: 'none'; reason: 'nothing' | 'outside' | 'not_text' | 'session_gone' }
  // The session does not run, and its worker answers for none of its files; why it does not, in Frontier's words.
  | { kind: 'inactive'; reason: string }
  | { kind: 'failed'; message: string };

// A file of the directory a chat's session works in, its worktree or its own folder, read-only, at the line the agent
// named: what Chat opens when a file in a transcript is pressed that no File Editor of the person's opens.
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
    if (!placeOf(session.value.directory(), file.path, null).inside) return { kind: 'none', reason: 'outside' };
    const read = await session.value.files.read({ path: file.path });
    if (read.ok) return read.value.text === null ? { kind: 'none', reason: 'not_text' } : { kind: 'read', file: read.value };
    if (!read.unavailable && !read.retriable && !session.value.isActive() && await refusedItsFiles(session.value)) return { kind: 'inactive', reason: session.value.inactiveReason() ?? read.message };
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
    const header = this.file === null ? null : ds('frontier-row', { padding: '2', gap: '2', class: 'file-header' },
      h('code', { class: 'file-path', title: path }, path),
      ds('frontier-spacer'),
      shown.kind === 'none' && shown.reason === 'outside' ? null : reload,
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
      const [heading, said] = shown.kind === 'failed' ? [t('file.failed'), shown.message]
        : shown.kind === 'inactive' ? [t('file.inactive'), sentence(shown.reason)]
        : [t(`file.${shown.reason}`), null];
      body = ds('frontier-stack', { fill: true, justify: 'center' }, ds('frontier-empty', {}, icon('file'), h('h2', {}, heading), said === null ? null : h('p', {}, said)));
    }
    this.root.replaceChildren(ds('frontier-stack', { fill: true, gap: '0' }, header, body));
  }
}

export function mountFile(context: PanelContext): void {
  new FileView(context).start();
}

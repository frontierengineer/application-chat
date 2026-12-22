import type { Attachment } from '../attachments.ts';
import { ds, h, icon, info } from './dom.ts';
import { bytes } from './format.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;

// The files a person attached, as they are handed over.
export async function attachmentsOf(files: readonly File[]): Promise<Attachment[]> {
  return Promise.all(files.map(async (file) => ({ name: file.name, type: file.type, data: new Uint8Array(await file.arrayBuffer()) })));
}

// A file attached to a prompt, its name and size, with the button that takes it off the prompt.
function attachmentChip(file: Attachment, language: string, t: Translate, remove: () => void): HTMLElement {
  const label = t('composer.remove_attachment', { name: file.name });
  return ds('frontier-chip', {},
    h('span', { title: file.name }, `${file.name} · ${bytes(file.data.length, language)}`),
    h('button', { type: 'button', 'aria-label': label, ...info(label, t('info.remove_attachment')), onclick: remove }, icon('close')),
  );
}

// The files of a prompt as chips in their row. One removed is taken out of files, then removed() draws again, and the
// keyboard goes to the chip that took its place, or to adding, the control that attaches files, when none is left.
export function drawChips(row: HTMLElement, files: Attachment[], language: string, t: Translate, removed: () => void, adding: HTMLElement): void {
  row.replaceChildren(...files.map((file, index) => attachmentChip(file, language, t, () => {
    files.splice(index, 1);
    removed();
    const buttons = [...row.querySelectorAll<HTMLElement>('frontier-chip > button')];
    (buttons[Math.min(index, buttons.length - 1)] ?? adding).focus();
  })));
}

// Where files are pasted or dropped: a paste of files attaches them and puts nothing in the field, and a drop anywhere
// on the zone attaches what was dropped, the zone marked while files are dragged over it.
export function takeFiles(zone: HTMLElement, field: HTMLElement, add: (files: File[]) => void): void {
  field.addEventListener('paste', (event) => {
    const files = [...((event as ClipboardEvent).clipboardData?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    add(files);
  });
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('dragging');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragging'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('dragging');
    add([...((event as DragEvent).dataTransfer?.files ?? [])]);
  });
}

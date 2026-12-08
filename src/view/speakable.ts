// An agent's reply as it streams, made into what is worth saying aloud: no code blocks or tables, no markdown
// marks, a link by its words and a bare address as "a link". Text is handed on at each word's end, so speech
// starts before a line is done; a link or inline code still open waits for its close.
export class Speakable {
  private line = '';
  private sent = 0;
  private fence = false;

  push(text: string): string {
    this.line += text;
    let out = '';
    let newline = this.line.indexOf('\n');
    while (newline !== -1) {
      out += this.finishLine(this.line.slice(0, newline));
      this.line = this.line.slice(newline + 1);
      this.sent = 0;
      newline = this.line.indexOf('\n');
    }
    return out + this.partial();
  }

  end(): string {
    const out = this.line === '' ? '' : this.finishLine(this.line);
    this.line = '';
    this.sent = 0;
    this.fence = false;
    return out;
  }

  private finishLine(line: string): string {
    if (/^\s*(```|~~~)/.test(line)) {
      this.fence = !this.fence;
      return '';
    }
    if (this.fence || /^\s*\|/.test(line) || /^\s*([-*_=]\s*){3,}$/.test(line)) return '';
    const said = clean(line.slice(this.sent), this.sent === 0).trim();
    if (said === '') return this.sent === 0 ? '' : '\n';
    return /[.!?:;,]$/.test(said) ? `${said}\n` : `${said}.\n`;
  }

  private partial(): string {
    if (this.fence) return '';
    const start = this.line.trimStart();
    if (this.sent === 0 && (/^(\||```|~~~)/.test(start) || /^(`{1,2}|~{1,2})$/.test(start))) return '';
    const cut = this.line.search(/\s\S*$/);
    if (cut <= this.sent) return '';
    const before = this.line.slice(0, cut);
    if (open(before)) return '';
    const said = clean(this.line.slice(this.sent, cut + 1), this.sent === 0);
    this.sent = cut + 1;
    return said;
  }
}

function open(text: string): boolean {
  if ((text.match(/`/g) ?? []).length % 2 === 1) return true;
  if (text.lastIndexOf('[') > text.lastIndexOf(']')) return true;
  const link = text.lastIndexOf('](');
  return link !== -1 && text.indexOf(')', link) === -1;
}

function clean(text: string, lineStart: boolean): string {
  let said = lineStart ? text.replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '') : text;
  said = said
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<?https?:\/\/[^\s)>]+>?/g, 'a link')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*|__|~~|\*/g, '')
    .replace(/(^|\s)_(\S)/g, '$1$2')
    .replace(/(\S)_(\s|$|[.,;:!?])/g, '$1$2')
    .replace(/<\/?[a-z][^>]*>/gi, '');
  return said;
}

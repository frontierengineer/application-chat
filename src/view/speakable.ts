// An agent's reply as it streams, made into what is worth saying aloud: no code blocks or tables, no markdown
// marks, a link by its words and a bare address as "a link". Text is handed on at each word's end, so speech
// starts before a line is done; a link or inline code still open waits for its close. A word is held until what
// follows it shows it has ended, so a stream that stops must say so: end() where the text is over, release() where it
// has only gone quiet.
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

  // What is held of a line that ends a sentence as it stands, '' when nothing is held; null in the middle of one.
  release(): string | null {
    if (this.fence || this.line === '') return '';
    if (this.unsaid() || open(this.line) || !endsSentence(clean(this.line, true))) return null;
    const said = clean(this.line.slice(this.sent), this.sent === 0);
    this.sent = this.line.length;
    return said;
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
    if (this.fence || this.unsaid()) return '';
    const cut = this.line.search(/\s\S*$/);
    if (cut <= this.sent) return '';
    const before = this.line.slice(0, cut);
    if (open(before)) return '';
    const said = clean(this.line.slice(this.sent, cut + 1), this.sent === 0);
    this.sent = cut + 1;
    return said;
  }

  // Whether the line has begun as a table's row or a code block's fence, or may yet be one.
  private unsaid(): boolean {
    const start = this.line.trimStart();
    return this.sent === 0 && (/^(\||```|~~~)/.test(start) || /^(`{1,2}|~{1,2})$/.test(start));
  }
}

const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'vs', 'etc', 'approx', 'cf']);

// Whether text that may yet go on ends a sentence as it stands. A full stop does only after a plain word: one after a
// number, an initial, an abbreviation or a part of a name may be in the middle of it.
function endsSentence(text: string): boolean {
  const said = text.trimEnd().replace(/["'”’)\]]+$/, '');
  if (/([!?…。！？]|\.\.)$/.test(said)) return true;
  const word = /(?:^|[\s"'“‘([—–-])(\p{L}[\p{L}'’]+)\.$/u.exec(said)?.[1];
  return word !== undefined && !ABBREVIATIONS.has(word.toLowerCase());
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

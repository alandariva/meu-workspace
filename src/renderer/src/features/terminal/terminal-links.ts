import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

const urlPattern = /(?<![\w+.-])(?:https?|file):\/\/[^\s\x00-\x1f\x7f<>"'`]+/gi;

function trimUrl(text: string) {
  while (text) {
    const last = text[text.length - 1];
    if ('.,;:!?'.includes(last)) {
      text = text.slice(0, -1);
      continue;
    }
    const opener = last === ')' ? '(' : last === ']' ? '[' : last === '}' ? '{' : null;
    if (!opener || text.split(last).length <= text.split(opener).length) break;
    text = text.slice(0, -1);
  }
  return text;
}

function columnAt(line: IBufferLine, offset: number, end: boolean) {
  for (let column = 0; column < line.length; column++) {
    const cell = line.getCell(column)!;
    const width = cell.getWidth();
    if (!width) continue;
    offset -= cell.getChars().length || 1;
    if (offset < 0) return column + (end ? width : 1);
  }
  return line.length;
}

export function terminalLinkProvider(term: Terminal, activate: (event: MouseEvent, url: string) => void): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const buffer = term.buffer.active;
      let index = y - 1;
      while (index > 0 && buffer.getLine(index)?.isWrapped) index--;

      const rows: { line: IBufferLine; offset: number; y: number }[] = [];
      let text = '';
      for (let line = buffer.getLine(index); line; line = buffer.getLine(++index)) {
        const next = buffer.getLine(index + 1);
        const wraps = next?.isWrapped === true;
        // xterm leaves one empty cell when a wide character is moved to the next row.
        const last = line.getCell(term.cols - 1);
        const hasPadding = wraps && last?.getWidth() === 1 && !last.getChars() && next?.getCell(0)?.getWidth() === 2;
        rows.push({ line, offset: text.length, y: index + 1 });
        text += line.translateToString(!wraps, 0, hasPadding ? term.cols - 1 : term.cols);
        if (!wraps) break;
      }

      const position = (offset: number, end: boolean) => {
        const row = rows.findLast((row) => row.offset <= offset)!;
        return { x: columnAt(row.line, offset - row.offset, end), y: row.y };
      };
      const links: ILink[] = [];
      for (const match of text.matchAll(urlPattern)) {
        const url = trimUrl(match[0]);
        if (url.endsWith('://')) continue;
        const start = position(match.index, false);
        const end = position(match.index + url.length - 1, true);
        if (start.y <= y && y <= end.y) links.push({ text: url, range: { start, end }, activate });
      }
      callback(links.length ? links : undefined);
    },
  };
}

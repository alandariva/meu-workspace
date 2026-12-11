// Bloqueio fixo de exclusões fora do projeto nos comandos dos agentes de API (bash e powershell).
//
// Vale em todos os modos de permissão, inclusive "Automático" e "Sem restrições", e não pergunta
// nada: o comando é recusado e o motivo volta ao modelo, que corrige e segue. Origem: em
// 2026-12-10 um agente rodou "rm -rf /e" no Git Bash para limpar a pasta E:\e; no Git Bash, /e é a
// raiz do disco E: inteiro.
//
// Regra: um trecho do comando (separado por &&, ||, ;, & ou quebra de linha; um pipeline inteiro
// conta como um trecho) que apaga algo (rm, rmdir, rd, del, Remove-Item, find -delete, git clean,
// ou fs.rmSync, shutil.rmtree etc. num código inline) é recusado quando cita um caminho fora da
// pasta da sessão e da pasta temporária: raiz de unidade, pasta do usuário, a própria pasta do
// projeto, um ".." que sai dela, uma variável que não dá para conferir (rm -rf "$DIR/"), ou quando
// um cd anterior saiu do projeto. Apagar dentro do projeto continua livre.
//
// Não é um sandbox: um script salvo em arquivo e executado depois passa por fora da regra.

import os from 'node:os';
import path from 'node:path';

const SHELL_DELETE = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred']);
const CMD_STYLE = new Set(['rd', 'del', 'erase', 'rmdir']);
const CODE_DELETE = /\b(?:rmSync|rmdirSync|unlinkSync|rimraf|rmtree|remove_dir_all|removeSync|emptyDirSync|removedirs)\b|\bfs(?:\.promises)?\.(?:rm|rmdir|unlink)\b|\bfsp\.(?:rm|rmdir|unlink)\b|\bos\.(?:remove|unlink|rmdir)\b|\.(?:unlink|rmdir)\(|(?:Directory|File)\]?(?:::|\.)Delete\b/i;
const FIND_DELETE = /\bfind\b[\s\S]*\s-delete\b/;
const GIT_CLEAN = /\bgit\b[^\n]*\bclean\b/;
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
// PowerShell automatic variables that are not paths.
const SAFE_VARS = new Set(['true', 'false', 'null', '_', 'psitem', 'lastexitcode', 'erroractionpreference', 'args', 'input']);

const STOP = '\\s\'"\x60;|&<>(),{}';
// Marker for a known variable (H home, T temporary folder, P project) inside the scanned text.
const HOLE = '\x01';
const KNOWN_VARS = [
  [/\$\{?HOME\}?(?!\w)|\$env:(?:USERPROFILE|HOME)\b|%USERPROFILE%|\$\{?USERPROFILE\}?(?!\w)/gi, 'H'],
  [/\$\{?(?:TMPDIR|TEMP|TMP)\}?(?!\w)|\$env:(?:TEMP|TMP)\b|%(?:TEMP|TMP)%/gi, 'T'],
  [/\$\{?PWD\}?(?!\w)|\$\(pwd\)/gi, 'P'],
];

/** Splits a command into top-level segments, keeping quoted text and pipelines whole. */
function segments(command, shell) {
  const out = [];
  let cur = '';
  let quote = null;
  const esc = shell === 'powershell' ? '\x60' : '\\';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === esc && quote === '"' && i + 1 < command.length) { cur += command[++i]; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === esc && i + 1 < command.length) { cur += c + command[++i]; continue; }
    if (c === '\'' || c === '"') { quote = c; cur += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    if (c === ';' || c === '\n' || c === '\r') { out.push(cur); cur = ''; continue; }
    if (c === '&' && command[i - 1] !== '>' && command[i + 1] !== '>') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const words = (seg) => seg.split(/[\s'"\x60;|&()<>{}=,]+/).filter(Boolean);
const base = (w) => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

function deletes(seg) {
  const verbs = words(seg).map(base).filter((w) => SHELL_DELETE.has(w));
  if (verbs.length) return { cmdStyle: verbs.some((v) => CMD_STYLE.has(v)) && !verbs.includes('rm') };
  if (CODE_DELETE.test(seg) || FIND_DELETE.test(seg) || GIT_CLEAN.test(seg)) return { cmdStyle: false };
  return null;
}

/**
 * Checks one command of the bash or powershell tool. Returns null when it may run, or the
 * reason given to the model when it is blocked.
 * o: { cwd, shell: 'bash'|'powershell', roots?: more paths of the project (its real path),
 *      temps?: temporary folders, home?, platform? }
 */
export function checkCommand(command, o) {
  if (typeof command !== 'string' || !command.trim() || !o || !o.cwd) return null;
  const win = (o.platform || process.platform) === 'win32';
  const P = win ? path.win32 : path.posix;
  const shell = o.shell === 'powershell' ? 'powershell' : 'bash';
  const home = o.home || os.homedir();
  const temps = (o.temps && o.temps.length ? o.temps : [os.tmpdir()]).map((t) => P.resolve(t));
  const roots = [o.cwd, ...(o.roots || [])].map((r) => P.resolve(r));
  const project = roots[0];

  const inside = (dir, p) => {
    const rel = P.relative(dir, p);
    return !!rel && rel !== '..' && !rel.startsWith('..' + P.sep) && !P.isAbsolute(rel);
  };
  const allowed = (p) => roots.some((r) => inside(r, p)) || temps.some((t) => t === p || inside(t, p));
  const under = (dir, rest) => P.resolve(dir, '.' + (/^[\\/]/.test(rest) ? rest : rest ? '/' + rest : ''));

  // A path as the shell sees it, made absolute; null for devices.
  const resolve = (raw, cwd) => {
    if (raw.startsWith(HOLE)) {
      const tag = raw[1];
      const at = tag === 'H' ? home : tag === 'T' ? temps[0] : project;
      return { abs: under(at, raw.slice(3)), shown: (tag === 'H' ? '~' : tag === 'T' ? '$TEMP' : '$PWD') + raw.slice(3) };
    }
    if (/^\/(?:dev|proc)(?:\/|$)/.test(raw) || /^nul$/i.test(raw)) return null;
    if (win && /^[A-Za-z]:$/.test(raw)) return { abs: raw.toUpperCase() + '\\', shown: raw };
    if (win && raw.startsWith('/')) {
      if (shell === 'bash') {
        const drive = /^\/([A-Za-z])(?=\/|$)/.exec(raw);
        if (drive) return { abs: under(drive[1].toUpperCase() + ':\\', raw.slice(2)), shown: raw, msys: drive[1].toUpperCase() };
        if (/^\/tmp(?:\/|$)/.test(raw)) return { abs: under(temps[0], raw.slice(4)), shown: raw };
        return { abs: under('C:\\Program Files\\Git', raw), shown: raw };
      }
      return { abs: P.resolve(cwd || project, raw), shown: raw };
    }
    return { abs: P.resolve(cwd || project, raw), shown: raw };
  };

  const why = (what) => 'Bloqueado pelo Meu Workspace: este comando apaga algo fora da pasta do projeto (' + what + '). ' +
    'Apagar só é permitido dentro de ' + project + ' e da pasta temporária. Use caminhos relativos dentro do projeto e confira o alvo antes de apagar. ' +
    'Se for mesmo preciso apagar fora do projeto, peça ao usuário para fazer isso. Não tente contornar este bloqueio.';

  // Known variables become markers that resolve to their folders; ~ is the home folder.
  let text = command;
  for (const [re, tag] of KNOWN_VARS) text = text.replace(re, HOLE + tag + HOLE);
  text = text.replace(new RegExp('(^|[' + STOP + '=])~(?=[\\\\/' + STOP + ']|$)', 'g'), '$1' + HOLE + 'H' + HOLE);

  const unknownVar = new RegExp('(?:^|[\\s\'"=(:,])(\\$\\{?([A-Za-z_]\\w*)\\}?|\\$env:([A-Za-z_]\\w*)|%([A-Za-z_]\\w*)%)', 'g');
  const quotedPath = new RegExp('^(?:' + HOLE + '[HTP]' + HOLE + '|[A-Za-z]:(?:[\\\\/]|$)|/|\\.\\.(?:[\\\\/]|$))');
  const scans = [
    new RegExp('(' + HOLE + '[HTP]' + HOLE + '[^' + STOP + ']*)', 'g'),
    new RegExp('(?<![\\w$' + HOLE + '])([A-Za-z]:(?!\\w)(?:[\\\\/][^' + STOP + ']*)?)', 'g'),
    new RegExp('(?<![\\w.$~:\\\\/\\-' + HOLE + '])(/[^' + STOP + ']*)', 'g'),
  ];

  let cwd = project;
  for (const seg of segments(text, shell)) {
    const ws = words(seg);
    if (ws.length && CD.has(base(ws[0]))) {
      const arg = ws.slice(1).find((w) => !w.startsWith('-'));
      const r = arg && arg !== '-' && !/^[$%]/.test(arg) ? resolve(arg, cwd) : arg ? null : resolve(HOLE + 'H' + HOLE, cwd);
      cwd = r ? r.abs : null;
      continue;
    }
    const del = deletes(seg);
    if (!del) continue;
    if (!cwd || !(cwd === project || allowed(cwd))) return why('antes de apagar, o comando muda para ' + (cwd || 'uma pasta que não dá para conferir'));

    // A variable that cannot be checked: empty, "rm -rf $DIR/" becomes "rm -rf /".
    for (const m of seg.matchAll(unknownVar)) {
      if (!SAFE_VARS.has((m[2] || m[3] || m[4] || '').toLowerCase())) {
        return 'Bloqueado pelo Meu Workspace: este comando apaga algo usando a variável ' + m[1] + ', que não dá para conferir (vazia, ela pode virar a raiz do disco). ' +
          'Escreva o caminho literal, relativo à pasta do projeto (' + project + ').';
      }
    }

    // Quoted paths are taken whole (they may contain spaces); the rest is scanned.
    const found = [];
    const rest = seg.replace(/'([^']*)'|"([^"]*)"/g, (m, a, b) => {
      const s = a ?? b;
      if (quotedPath.test(s) && !s.includes('\n')) { found.push(s); return ' '; }
      return m;
    });
    for (const re of scans) for (const m of rest.matchAll(re)) found.push(m[1]);
    for (const w of words(rest)) if (/(^|[\\/])\.\.([\\/]|$)/.test(w) && !/^[A-Za-z]:|^\//.test(w)) found.push(w);

    for (const raw of found) {
      if (del.cmdStyle && /^\/[A-Za-z?]$/.test(raw)) continue; // rd /s /q, del /f: switches
      if (SHELL_DELETE.has(base(raw)) && /[\\/]/.test(raw)) continue; // /usr/bin/rm itself
      const r = resolve(raw, cwd);
      if (!r || allowed(r.abs)) continue;
      const notes = [];
      if (r.msys) notes.push('no Git Bash, /' + raw[1] + ' é a raiz do disco ' + r.msys + ':\\');
      if (roots.includes(r.abs)) notes.push('é a própria pasta do projeto');
      return why(r.shown + ' → ' + r.abs + (notes.length ? '; ' + notes.join('; ') : ''));
    }
  }
  return null;
}

'use strict';
// Local tools for the API agents (OpenAI, Anthropic, Ollama). The CLIs bring their own tools;
// an agent driven straight through a model API gets these, run by the app inside the session
// folder. Names and inputs follow Claude Code's (Read, Edit, Bash…) so the transcript cards
// show the same command boxes, file links and diffs as for the CLI sessions.
//
// Every tool has an access level that the permission mode turns into allow / ask / deny:
//   read: Read, LS, Glob, Grep        edit: Write, Edit        exec: Bash

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { cleanEnv } = require('../base');

const MAX_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT = 60000;          // characters of tool output sent back to the model
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', 'target', '.cache']);
const isWin = process.platform === 'win32';

const TOOL_DEFS = [
  {
    name: 'Read', access: 'read',
    description: 'Lê um arquivo de texto e devolve as linhas numeradas (formato `cat -n`). Use offset/limit para arquivos grandes (máx. 2000 linhas por chamada).',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Caminho do arquivo (absoluto ou relativo à pasta de trabalho).' },
        offset: { type: 'integer', description: 'Linha inicial (1 = primeira). Opcional.' },
        limit: { type: 'integer', description: 'Quantidade de linhas. Opcional.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write', access: 'edit',
    description: 'Cria ou sobrescreve um arquivo com o conteúdo informado (cria as pastas que faltarem). Prefira Edit para alterar arquivos existentes.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Caminho do arquivo.' },
        content: { type: 'string', description: 'Conteúdo completo do arquivo.' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'Edit', access: 'edit',
    description: 'Substitui um trecho exato de um arquivo. old_string precisa aparecer uma única vez (inclua contexto suficiente), a menos que replace_all seja true. Leia o arquivo antes de editar.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Caminho do arquivo.' },
        old_string: { type: 'string', description: 'Texto exato a substituir (respeitando espaços e indentação).' },
        new_string: { type: 'string', description: 'Texto novo.' },
        replace_all: { type: 'boolean', description: 'Substituir todas as ocorrências. Opcional.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'LS', access: 'read',
    description: 'Lista o conteúdo de uma pasta (pastas terminam com /).',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Pasta (padrão: a pasta de trabalho).' } },
    },
  },
  {
    name: 'Glob', access: 'read',
    description: 'Encontra arquivos por padrão glob (ex.: "src/**/*.ts", "**/package.json"). Ignora node_modules, .git e pastas de build. Resultados do mais recente para o mais antigo.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Padrão glob relativo à pasta de busca.' },
        path: { type: 'string', description: 'Pasta onde buscar (padrão: a pasta de trabalho).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Grep', access: 'read',
    description: 'Busca uma expressão regular (sintaxe JavaScript) no conteúdo dos arquivos. Devolve arquivo:linha: texto, ou só os arquivos com output_mode="files".',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Expressão regular.' },
        path: { type: 'string', description: 'Arquivo ou pasta onde buscar (padrão: a pasta de trabalho).' },
        glob: { type: 'string', description: 'Filtra os arquivos por glob (ex.: "*.js"). Opcional.' },
        case_insensitive: { type: 'boolean', description: 'Ignorar maiúsculas/minúsculas. Opcional.' },
        output_mode: { type: 'string', enum: ['content', 'files'], description: 'content (padrão) ou files.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Bash', access: 'exec',
    description: isWin
      ? 'Executa um comando no PowerShell, na pasta de trabalho. Devolve stdout+stderr e o código de saída. Use sintaxe do PowerShell. Tempo limite padrão 120 s (máx. 600 s).'
      : 'Executa um comando no shell (bash/sh), na pasta de trabalho. Devolve stdout+stderr e o código de saída. Tempo limite padrão 120 s (máx. 600 s).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Comando a executar.' },
        description: { type: 'string', description: 'O que o comando faz, em poucas palavras.' },
        timeout: { type: 'integer', description: 'Tempo limite em milissegundos. Opcional.' },
      },
      required: ['command'],
    },
  },
];

const BY_NAME = new Map(TOOL_DEFS.map((t) => [t.name, t]));

const inside = (dir, file) => { const r = path.relative(dir, file); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };

/**
 * What the permission mode says about one call: 'allow', 'ask' or 'deny' (+ reason).
 * Edits outside the session folder always ask, except with "Automático" or "Sem restrições".
 */
function decide(name, input, { permissionMode, cwd, allowed }) {
  const def = BY_NAME.get(name);
  if (!def) return { decision: 'allow' }; // unknown tool: runTool answers with an error
  if (def.access === 'read') return { decision: 'allow' };
  const mode = permissionMode || 'ask';
  if (mode === 'plan') return { decision: 'deny', reason: 'Modo plano: só leitura. Apresente o plano ao usuário em vez de alterar arquivos ou rodar comandos.' };
  if (mode === 'bypass' || mode === 'auto') return { decision: 'allow' };
  if (allowed && allowed.has(name)) return { decision: 'allow' };
  if (def.access === 'edit') {
    const file = input && typeof input.file_path === 'string' ? resolvePath(cwd, input.file_path) : null;
    const outside = file && cwd && !inside(cwd, file);
    if (mode === 'acceptEdits' && !outside) return { decision: 'allow' };
    return { decision: 'ask', reason: outside ? 'Arquivo fora da pasta da sessão' : '' };
  }
  return { decision: 'ask' };
}

function resolvePath(cwd, p) {
  const s = String(p || '').trim();
  if (!s) return cwd || process.cwd();
  return path.normalize(path.isAbsolute(s) ? s : path.resolve(cwd || process.cwd(), s));
}

const cap = (s, n = MAX_OUTPUT) => (s.length > n ? `${s.slice(0, n)}\n… [saída truncada: ${s.length.toLocaleString('pt-BR')} caracteres]` : s);

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Glob → RegExp over '/'-separated relative paths (supports **, *, ?, {a,b}, [..]). */
function globToRegex(glob) {
  let g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  // A bare pattern without a folder matches at any depth ("*.js" → "**/*.js").
  if (!g.includes('/')) g = `**/${g}`;
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += `(?:${g.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`;
      i = end;
    } else if (c === '[') {
      const end = g.indexOf(']', i);
      if (end < 0) { re += '\\['; continue; }
      re += `[${g.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = end;
    } else re += c.replace(/[.+^$()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, isWin ? 'i' : '');
}

/** Walks a folder, yielding files (skips heavy folders unless the pattern names them). */
function* walk(root, { includeSkipped = false, limit = 20000 } = {}) {
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!includeSkipped && SKIP_DIRS.has(e.name)) continue;
        stack.push(full);
      } else if (e.isFile()) {
        if (++seen > limit) return;
        yield full;
      }
    }
  }
}

const rel = (root, file) => path.relative(root, file).replace(/\\/g, '/');

// ---- tool implementations -------------------------------------------------------------

function toolRead(input, { cwd }) {
  const file = resolvePath(cwd, input.file_path);
  const st = fs.statSync(file);
  if (st.isDirectory()) throw new Error(`${file} é uma pasta. Use LS.`);
  if (st.size > 50 * 1024 * 1024) throw new Error(`Arquivo grande demais (${st.size} bytes).`);
  const buf = fs.readFileSync(file);
  if (isBinary(buf)) throw new Error('Arquivo binário: não dá para ler como texto.');
  const lines = buf.toString('utf8').split(/\r?\n/);
  const offset = Math.max(1, Number(input.offset) || 1);
  const limit = Math.min(MAX_READ_LINES, Math.max(1, Number(input.limit) || MAX_READ_LINES));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const width = String(offset + slice.length).length;
  let out = slice.map((l, i) => `${String(offset + i).padStart(width)}\t${l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + '…' : l}`).join('\n');
  if (!lines.length || (lines.length === 1 && !lines[0])) out = '(arquivo vazio)';
  if (offset - 1 + slice.length < lines.length) out += `\n… (${lines.length} linhas no total; continue com offset=${offset + slice.length})`;
  return { output: out };
}

function toolWrite(input, { cwd }) {
  if (typeof input.content !== 'string') throw new Error('content precisa ser texto.');
  const file = resolvePath(cwd, input.file_path);
  const existed = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, input.content, 'utf8');
  const n = input.content.split('\n').length;
  return { output: `${existed ? 'Arquivo sobrescrito' : 'Arquivo criado'}: ${file} (${n} linha${n === 1 ? '' : 's'})`, changedFiles: [file] };
}

function toolEdit(input, { cwd }) {
  const file = resolvePath(cwd, input.file_path);
  const oldS = String(input.old_string ?? '');
  const newS = String(input.new_string ?? '');
  if (!oldS) throw new Error('old_string vazio. Para criar um arquivo use Write.');
  if (oldS === newS) throw new Error('old_string e new_string são iguais.');
  const text = fs.readFileSync(file, 'utf8');
  // Files with CRLF: match the model's LF text against the file's line endings.
  const crlf = text.includes('\r\n');
  const o = crlf && !oldS.includes('\r\n') ? oldS.replace(/\n/g, '\r\n') : oldS;
  const nw = crlf && !newS.includes('\r\n') ? newS.replace(/\n/g, '\r\n') : newS;
  const count = text.split(o).length - 1;
  if (!count) throw new Error('old_string não encontrado no arquivo. Leia o arquivo de novo e copie o trecho exato.');
  if (count > 1 && !input.replace_all) throw new Error(`old_string aparece ${count} vezes. Inclua mais contexto ou use replace_all=true.`);
  const next = input.replace_all ? text.split(o).join(nw) : text.replace(o, () => nw);
  fs.writeFileSync(file, next, 'utf8');
  return { output: `Arquivo editado: ${file} (${input.replace_all ? count : 1} substituição${(input.replace_all ? count : 1) === 1 ? '' : 'ões'})`, changedFiles: [file] };
}

function toolLs(input, { cwd }) {
  const dir = resolvePath(cwd, input.path);
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => (a.endsWith('/') === b.endsWith('/') ? a.localeCompare(b) : a.endsWith('/') ? -1 : 1));
  const shown = entries.slice(0, 1000);
  return { output: `${dir}\n${shown.map((e) => `  ${e}`).join('\n') || '  (vazia)'}${entries.length > shown.length ? `\n  … +${entries.length - shown.length}` : ''}` };
}

function toolGlob(input, { cwd }) {
  const root = resolvePath(cwd, input.path);
  const re = globToRegex(input.pattern);
  const includeSkipped = [...SKIP_DIRS].some((d) => String(input.pattern).includes(d));
  const hits = [];
  for (const f of walk(root, { includeSkipped })) {
    if (re.test(rel(root, f))) {
      let mtime = 0;
      try { mtime = fs.statSync(f).mtimeMs; } catch { /* ignore */ }
      hits.push({ f, mtime });
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  const shown = hits.slice(0, 500);
  if (!shown.length) return { output: 'Nenhum arquivo encontrado.' };
  return { output: shown.map((h) => h.f).join('\n') + (hits.length > shown.length ? `\n… +${hits.length - shown.length} arquivos` : '') };
}

function toolGrep(input, { cwd }) {
  const target = resolvePath(cwd, input.path);
  let re;
  try { re = new RegExp(input.pattern, input.case_insensitive ? 'i' : ''); } catch (e) { throw new Error(`Expressão regular inválida: ${e.message}`); }
  const filter = input.glob ? globToRegex(input.glob) : null;
  const filesOnly = input.output_mode === 'files';
  let files;
  try { files = fs.statSync(target).isFile() ? [target] : [...walk(target)]; } catch (e) { throw new Error(`Caminho não encontrado: ${target}`); }
  const root = fs.statSync(target).isFile() ? path.dirname(target) : target;
  const out = [];
  let matches = 0;
  let matchedFiles = 0;
  for (const f of files) {
    if (filter && !filter.test(rel(root, f))) continue;
    let buf;
    try {
      if (fs.statSync(f).size > MAX_FILE_BYTES) continue;
      buf = fs.readFileSync(f);
    } catch { continue; }
    if (isBinary(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    let hit = false;
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      hit = true;
      if (filesOnly) break;
      if (++matches <= 300) out.push(`${f}:${i + 1}: ${lines[i].length > 300 ? lines[i].slice(0, 300) + '…' : lines[i]}`);
    }
    if (hit) { matchedFiles++; if (filesOnly && matchedFiles <= 500) out.push(f); }
  }
  if (!out.length) return { output: 'Nenhuma ocorrência.' };
  const more = filesOnly ? matchedFiles - out.length : matches - out.length;
  return { output: out.join('\n') + (more > 0 ? `\n… +${more} ${filesOnly ? 'arquivos' : 'ocorrências'}` : '') };
}

function shellSpec(command) {
  if (isWin) return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command] };
  const sh = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
  return { cmd: sh, args: ['-c', command] };
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (isWin) spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-proc.pid, 'SIGKILL');
  } catch { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
}

function toolBash(input, { cwd, signal, onOutput }) {
  const command = String(input.command || '').trim();
  if (!command) throw new Error('Comando vazio.');
  const timeout = Math.min(600000, Math.max(1000, Number(input.timeout) || 120000));
  const { cmd, args } = shellSpec(command);
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let aborted = false;
    const proc = spawn(cmd, args, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
      env: cleanEnv(),
      windowsHide: true,
      detached: !isWin, // own process group, so the whole tree can be killed
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      if (out.length < MAX_OUTPUT * 4) out += s;
      if (onOutput) onOutput(s);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    const timer = setTimeout(() => { timedOut = true; killTree(proc); }, timeout);
    const onAbort = () => { aborted = true; killTree(proc); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const finish = (code, err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      let text = out.replace(/\r\n/g, '\n').trimEnd();
      if (err) text += `${text ? '\n' : ''}Erro ao iniciar: ${err.message}`;
      if (timedOut) text += `\n[comando encerrado: passou do tempo limite de ${timeout / 1000} s]`;
      if (aborted) text += '\n[comando interrompido pelo usuário]';
      const exitCode = err ? null : code;
      resolve({
        output: cap(`${text || '(sem saída)'}\n[código de saída: ${exitCode ?? '—'}]`),
        isError: !!err || timedOut || aborted || code !== 0,
        exitCode,
      });
    };
    proc.on('error', (e) => finish(null, e));
    proc.on('close', (code) => finish(code));
  });
}

const IMPL = { Read: toolRead, Write: toolWrite, Edit: toolEdit, LS: toolLs, Glob: toolGlob, Grep: toolGrep, Bash: toolBash };

/**
 * Runs one tool call. Never throws: failures come back as { isError: true }.
 * ctx: { cwd, signal, onOutput(delta) } → { output, isError, exitCode?, changedFiles? }
 */
async function runTool(name, input, ctx) {
  const impl = IMPL[name];
  if (!impl) return { output: `Ferramenta desconhecida: ${name}. Disponíveis: ${TOOL_DEFS.map((t) => t.name).join(', ')}.`, isError: true };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { output: 'Entrada inválida: esperado um objeto JSON.', isError: true };
  const missing = (BY_NAME.get(name).parameters.required || []).filter((k) => input[k] === undefined || input[k] === null);
  if (missing.length) return { output: `Parâmetro obrigatório ausente: ${missing.join(', ')}.`, isError: true };
  try {
    const r = await impl(input, ctx || {});
    return { isError: false, ...r, output: cap(String(r.output ?? '')) };
  } catch (e) {
    return { output: `Erro: ${e.message}`, isError: true };
  }
}

module.exports = { TOOL_DEFS, runTool, decide, resolvePath, globToRegex };

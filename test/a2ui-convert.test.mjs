// Tests for src/renderer/a2ui/convert.js (A2UI v1.0 converters).
// Plain Node ESM, no framework:  node test/a2ui-convert.test.mjs
import assert from 'node:assert/strict';
import {
  questionsToA2UI, answersFromAction, permissionToA2UI, responseFromAction,
  schemaToA2UI, valuesFromAction, questionMap, toIdentifier, surfaceIdFor, BASIC_CATALOG_ID,
} from '../src/renderer/src/a2ui/convert.js';

let failures = 0;
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   - ${name}`); } catch (e) {
    failures++;
    console.log(`FAIL - ${name}\n       ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

// ---------------------------------------------------------------------------
// Structural validator (A2UI v1.0, basic catalog)

const ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CATALOG = {
  Text: { req: ['text'], props: ['text', 'variant'], variants: ['caption', 'body'] },
  Image: { req: ['url'], props: ['url', 'description', 'fit', 'variant'] },
  Icon: { req: ['name'], props: ['name'] },
  Video: { req: ['url'], props: ['url', 'posterUrl'] },
  AudioPlayer: { req: ['url'], props: ['url', 'description'] },
  Row: { req: ['children'], props: ['children', 'justify', 'align'] },
  Column: { req: ['children'], props: ['children', 'justify', 'align'] },
  List: { req: ['children'], props: ['children', 'direction', 'align'] },
  Card: { req: ['child'], props: ['child'] },
  Tabs: { req: ['tabs'], props: ['tabs'] },
  Modal: { req: ['trigger', 'content'], props: ['trigger', 'content'] },
  Divider: { req: [], props: ['axis'] },
  Button: { req: ['child', 'action'], props: ['child', 'variant', 'action'], variants: ['default', 'primary', 'borderless'], checkable: true },
  TextField: { req: ['label', 'value'], props: ['label', 'value', 'placeholder', 'variant'], variants: ['longText', 'number', 'shortText', 'obscured'], checkable: true, valueType: 'string' },
  CheckBox: { req: ['label', 'value'], props: ['label', 'value'], checkable: true, valueType: 'boolean' },
  ChoicePicker: { req: ['options', 'value'], props: ['label', 'variant', 'options', 'value', 'displayStyle', 'filterable'], variants: ['multipleSelection', 'mutuallyExclusive'], checkable: true, valueType: 'array' },
  Slider: { req: ['value', 'max'], props: ['label', 'min', 'max', 'value', 'steps'], checkable: true, valueType: 'number' },
  DateTimeInput: { req: ['value'], props: ['value', 'enableDate', 'enableTime', 'min', 'max', 'label'], checkable: true, valueType: 'string' },
};
const COMMON_PROPS = ['id', 'component', 'weight', '@catalogId', '@accessibility', '@metadata', '@checks'];
const FUNCTIONS = new Set(['required', 'regex', 'length', 'numeric', 'email', 'formatString', 'formatNumber', 'formatCurrency', 'formatDate', 'pluralize', 'openUrl', 'and', 'or', 'not']);
const MESSAGE_KEYS = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface', 'callRendererFunction', 'agentFunctionResponse'];

function readPointer(obj, path) {
  if (path === '/' || path === '') return obj;
  let cur = obj;
  for (const k of path.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (cur == null || typeof cur !== 'object' || !(k in cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function setPointer(obj, path, value) {
  const keys = path.split('/').slice(1);
  let cur = obj;
  for (const k of keys.slice(0, -1)) cur = cur[k] ??= {};
  cur[keys.at(-1)] = value;
}

function findPaths(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => findPaths(x, out));
  else if (v && typeof v === 'object') {
    if (typeof v['@path'] === 'string') out.push(v['@path']);
    for (const [k, x] of Object.entries(v)) if (k !== '@path') findPaths(x, out);
  }
  return out;
}

function findUndefined(v, at = '$') {
  if (v === undefined) return at;
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const r = findUndefined(v[i], `${at}[${i}]`); if (r) return r; } }
  else if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { const r = findUndefined(x, `${at}.${k}`); if (r) return r; } }
  return null;
}

function validate(messages) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!Array.isArray(messages) || !messages.length) return ['messages must be a non-empty array'];
  const u = findUndefined(messages);
  if (u) err(`undefined value at ${u} (would be dropped by JSON)`);
  let surfaceId = null;
  let dataModel = {};
  const comps = [];
  messages.forEach((m, i) => {
    if (m.version !== '1.0') err(`message ${i}: version must be "1.0"`);
    const keys = Object.keys(m).filter((k) => k !== 'version');
    if (keys.length !== 1 || !MESSAGE_KEYS.includes(keys[0])) return err(`message ${i}: must have exactly one of ${MESSAGE_KEYS.join('|')}, got ${keys}`);
    const body = m[keys[0]];
    if (i === 0 && keys[0] !== 'createSurface') err('first message must be createSurface');
    if (keys[0] === 'createSurface') {
      surfaceId = body.surfaceId;
      if (typeof surfaceId !== 'string' || !surfaceId) err('createSurface.surfaceId required');
      if (body.catalogId !== BASIC_CATALOG_ID) err(`unexpected catalogId ${body.catalogId}`);
      if (body.dataModel) dataModel = body.dataModel;
      if (body.components) comps.push(...body.components);
    } else if (keys[0] === 'updateComponents') {
      if (body.surfaceId !== surfaceId) err(`updateComponents.surfaceId ${body.surfaceId} != ${surfaceId}`);
      if (!Array.isArray(body.components) || !body.components.length) err('updateComponents.components must be non-empty');
      else comps.push(...body.components);
    }
  });
  if (!comps.length) return [...errors, 'no components'];
  if (comps[0].id !== 'root') err(`root must come first (got ${comps[0].id})`);
  const index = new Map();
  comps.forEach((c, i) => {
    if (typeof c.id !== 'string' || !ID_RE.test(c.id)) err(`invalid component id ${JSON.stringify(c.id)}`);
    if (index.has(c.id)) err(`duplicate id ${c.id}`);
    index.set(c.id, i);
  });
  if (comps.filter((c) => c.id === 'root').length !== 1) err('exactly one root required');
  const parentOf = new Map();
  const ref = (from, to, i) => {
    if (typeof to !== 'string') return err(`${from}: child reference must be a string id`);
    if (!index.has(to)) return err(`${from}: child "${to}" does not exist`);
    if (parentOf.has(to)) err(`${to} has two parents (${parentOf.get(to)}, ${from})`);
    parentOf.set(to, from);
    if (index.get(to) < i) err(`${from} must come before its child ${to}`);
  };
  comps.forEach((c, i) => {
    const def = CATALOG[c.component];
    if (!def) return err(`${c.id}: unknown component type ${c.component}`);
    for (const p of def.req) if (c[p] === undefined) err(`${c.id} (${c.component}): missing required "${p}"`);
    for (const k of Object.keys(c)) if (!COMMON_PROPS.includes(k) && !def.props.includes(k)) err(`${c.id} (${c.component}): unknown property "${k}"`);
    if (c.variant !== undefined && def.variants && !def.variants.includes(c.variant)) err(`${c.id}: invalid variant ${c.variant}`);
    if (c['@checks'] !== undefined) {
      if (!def.checkable) err(`${c.id}: @checks on non-checkable ${c.component}`);
      if (!Array.isArray(c['@checks'])) err(`${c.id}: @checks must be an array`);
      else for (const ch of c['@checks']) {
        const call = ch && ch.condition && ch.condition['@call'];
        if (!FUNCTIONS.has(call) && !(ch && ch.condition && typeof ch.condition['@path'] === 'string')) err(`${c.id}: check condition must call a basic-catalog function (got ${call})`);
        if (ch.message !== undefined && typeof ch.message !== 'string') err(`${c.id}: check message must be a string`);
      }
    }
    if (c['@metadata'] !== undefined && (typeof c['@metadata'] !== 'object' || Array.isArray(c['@metadata']))) err(`${c.id}: @metadata must be an object`);
    if (Array.isArray(c.children)) c.children.forEach((ch) => ref(c.id, ch, i));
    else if (c.children && typeof c.children === 'object') ref(c.id, c.children.componentId, i);
    if (c.child !== undefined) ref(c.id, c.child, i);
    if (c.trigger !== undefined) ref(c.id, c.trigger, i);
    if (c.content !== undefined) ref(c.id, c.content, i);
    if (Array.isArray(c.tabs)) c.tabs.forEach((t) => ref(c.id, t.child, i));
    if (c.component === 'Button') {
      const ev = c.action && c.action.event;
      if (!ev && !(c.action && c.action.functionCall)) err(`${c.id}: action needs event or functionCall`);
      if (ev && (typeof ev.name !== 'string' || !ev.name)) err(`${c.id}: event.name required`);
      if (ev && ev.context !== undefined && (typeof ev.context !== 'object' || Array.isArray(ev.context))) err(`${c.id}: event.context must be an object`);
      if (index.has(c.child) && comps[index.get(c.child)].component !== 'Text') err(`${c.id}: button label should be a Text`);
    }
    if (c.component === 'ChoicePicker') {
      if (!Array.isArray(c.options) || !c.options.length) err(`${c.id}: options must be a non-empty array`);
      else {
        for (const o of c.options) {
          if (typeof o.value !== 'string' || o.label === undefined) err(`${c.id}: option needs label and string value`);
          if (Object.keys(o).some((k) => k !== 'label' && k !== 'value')) err(`${c.id}: option has extra keys ${Object.keys(o)}`);
        }
        const vals = c.options.map((o) => o.value);
        if (new Set(vals).size !== vals.length) err(`${c.id}: duplicate option values`);
      }
    }
    // Two-way bound inputs: the bound path must exist in the initial data model with the right type.
    if (def.valueType && c.value && typeof c.value['@path'] === 'string') {
      const v = readPointer(dataModel, c.value['@path']);
      const ok = def.valueType === 'array' ? Array.isArray(v) : typeof v === def.valueType;
      if (!ok) err(`${c.id}: bound path ${c.value['@path']} should hold a ${def.valueType} in the data model (got ${JSON.stringify(v)})`);
    }
    for (const p of findPaths(c)) if (readPointer(dataModel, p) === undefined) err(`${c.id}: path ${p} not in data model`);
  });
  for (const c of comps) if (c.id !== 'root' && !parentOf.has(c.id)) err(`${c.id} is not referenced by any parent (orphan)`);
  return errors;
}

function assertValid(messages) {
  const errors = validate(messages);
  assert.deepEqual(errors, [], `A2UI validation errors:\n  ${errors.join('\n  ')}`);
  assert.deepEqual(JSON.parse(JSON.stringify(messages)), messages, 'messages must survive JSON round-trip');
}

// ---------------------------------------------------------------------------
// Renderer simulation: edit the data model like inputs would, click a button.

function surfaceOf(messages) {
  const cs = messages.find((m) => m.createSurface).createSurface;
  const comps = messages.flatMap((m) => (m.createSurface && m.createSurface.components) || (m.updateComponents && m.updateComponents.components) || []);
  const byId = new Map(comps.map((c) => [c.id, c]));
  return { surfaceId: cs.surfaceId, dm: structuredClone(cs.dataModel || {}), comps, byId };
}

const textOf = (s, id) => s.byId.get(id).text;
const allText = (s) => s.comps.filter((c) => c.component === 'Text').map((c) => c.text).join('\n');
const buttons = (s) => s.comps.filter((c) => c.component === 'Button');
const buttonFor = (s, name) => buttons(s).find((b) => b.action.event.name === name);

/** Bound path of the first input matching pred. */
function pathOf(s, pred) {
  const c = s.comps.find(pred);
  assert.ok(c, 'input not found');
  return c.value['@path'];
}

function resolve(v, dm) {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v['@path'] === 'string') return structuredClone(readPointer(dm, v['@path']));
  return v;
}

function evalCheck(ch, dm) {
  const args = Object.fromEntries(Object.entries(ch.condition.args || {}).map(([k, v]) => [k, resolve(v, dm)]));
  const v = args.value;
  switch (ch.condition['@call']) {
    case 'required': return !(v == null || v === '' || (Array.isArray(v) && v.length === 0));
    case 'email': return typeof v === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
    case 'length': { const n = String(v ?? '').length; return (args.min == null || n >= args.min) && (args.max == null || n <= args.max); }
    default: return true;
  }
}

/** Clicks the button whose event name is `name`; returns { action, blocked: [failed check messages] }. */
function click(s, name, edits = {}) {
  for (const [path, v] of Object.entries(edits)) setPointer(s.dm, path, v);
  const btn = buttonFor(s, name);
  assert.ok(btn, `button for action ${name} not found`);
  const blocked = (btn['@checks'] || []).filter((ch) => !evalCheck(ch, s.dm)).map((ch) => ch.message);
  const ctx = Object.fromEntries(Object.entries(btn.action.event.context || {}).map(([k, v]) => [k, resolve(v, s.dm)]));
  return {
    blocked,
    action: { name, surfaceId: s.surfaceId, sourceComponentId: btn.id, timestamp: new Date().toISOString(), context: ctx },
  };
}

// ---------------------------------------------------------------------------
// Fixtures (shapes taken from src/main/providers/claude.js and codex.js)

const OPT_CLAUDE = [{ id: 'allow', label: 'Permitir', style: 'primary' }, { id: 'always', label: 'Sempre permitir (regra)', style: 'secondary' }, { id: 'deny', label: 'Negar', style: 'danger' }];
const OPT_CODEX_CMD = [{ id: 'allow', label: 'Permitir', style: 'primary' }, { id: 'always', label: 'Permitir nesta sessão', style: 'secondary' }, { id: 'deny', label: 'Negar', style: 'danger' }, { id: 'abort', label: 'Negar e parar', style: 'danger' }];

const claudeBash = {
  requestId: 'c3f1e2a0-7b1d-4c55-9a1e-0d2b5e8f9a10', permKind: 'tool', toolName: 'Bash', toolId: 'toolu_01AbCdEf',
  title: 'Bash: npm test -- --watch=false', input: { command: 'npm test -- --watch=false', description: 'Run the test suite' },
  reason: '', suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }],
  options: OPT_CLAUDE, questions: null,
};
const codexCommand = {
  requestId: '7', permKind: 'command', toolName: 'Shell', toolId: 'call_9',
  title: 'git status --porcelain && rm -rf dist/*.map', input: { command: 'git status --porcelain && rm -rf dist/*.map', cwd: 'E:\\projetos\\app', actions: [{ type: 'unknown', command: 'git status' }] },
  reason: 'Preciso limpar os mapas de origem antigos', options: OPT_CODEX_CMD,
};
const codexLegacyCommand = {
  requestId: 'exec-1', permKind: 'command', toolName: 'Shell', title: 'bash -lc npm run build',
  input: { command: ['bash', '-lc', "npm run build && echo 'ok'"], cwd: '/home/u/app' }, reason: '', options: OPT_CODEX_CMD,
};
const codexPatch = {
  requestId: '12', permKind: 'patch', toolName: 'Edit', toolId: 'item_3',
  title: 'src/util.js, docs/NOTES.md, old.txt',
  input: {
    changes: [
      { path: 'src/util.js', kind: { type: 'update', move_path: null }, diff: '@@ -1,3 +1,3 @@\n-export const a = 1;\n+export const a = 2;\n export const b = 3;\n' },
      { path: 'docs/NOTES.md', kind: { type: 'add' }, diff: '# Notas\n\n```js\nconsole.log(1)\n```\n' },
      { path: 'old.txt', kind: { type: 'delete' }, diff: 'conteúdo antigo\n' },
    ],
    grantRoot: null,
  },
  reason: '', options: [{ id: 'allow', label: 'Aplicar', style: 'primary' }, { id: 'always', label: 'Aplicar nesta sessão', style: 'secondary' }, { id: 'deny', label: 'Recusar', style: 'danger' }],
};
const codexLegacyPatch = {
  requestId: 'patch-legacy', permKind: 'patch', toolName: 'Edit', title: 'Aplicar alterações em arquivos',
  input: { changes: { 'src/a.rs': { update: { unified_diff: '@@ -1 +1 @@\n-fn a() {}\n+fn a() -> u8 { 1 }\n', move_path: 'src/b.rs' } }, 'NEW.md': { add: { content: 'hello\n' } } }, grantRoot: '/repo' },
  reason: 'precisa escrever fora do workspace', options: codexPatch.options,
};
const claudeEdit = {
  requestId: 'e1', permKind: 'tool', toolName: 'Edit', title: 'Edit: E:\\projetos\\app\\src\\main.js',
  input: { file_path: 'E:\\projetos\\app\\src\\main.js', old_string: 'const port = 3000;', new_string: 'const port = Number(process.env.PORT) || 3000;' },
  reason: '', options: [OPT_CLAUDE[0], OPT_CLAUDE[2]],
};
const claudeMultiEdit = {
  requestId: 'e2', permKind: 'tool', toolName: 'MultiEdit', title: 'MultiEdit: src/a.js',
  input: { file_path: 'src/a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'x\ny', new_string: 'z', replace_all: true }] },
  reason: '', options: [OPT_CLAUDE[0], OPT_CLAUDE[2]],
};
const claudeWrite = {
  requestId: 'e3', permKind: 'tool', toolName: 'Write', title: 'Write: README.md',
  input: { file_path: 'README.md', content: '# Projeto\n\nTexto.\n' }, reason: '', options: [OPT_CLAUDE[0], OPT_CLAUDE[2]],
};
const claudePlan = {
  requestId: 'p1', permKind: 'plan', toolName: 'ExitPlanMode', title: 'ExitPlanMode',
  input: { plan: '## Plano\n\n1. Criar `convert.js`\n2. Escrever testes\n3. Rodar `node test/a2ui-convert.test.mjs`' },
  reason: '', options: [{ id: 'allow', label: 'Aprovar plano e executar', style: 'primary' }, { id: 'deny', label: 'Continuar planejando', style: 'danger' }],
};
const claudeQuestion = {
  requestId: 'q-claude-1', permKind: 'question', toolName: 'AskUserQuestion', title: 'AskUserQuestion',
  input: { questions: [] },
  questions: [
    { id: 'Qual linguagem?', header: 'Linguagem', question: 'Qual linguagem?', multiSelect: false, options: [{ label: 'Python', description: 'Rápido de escrever' }, { label: 'Rust', description: 'Rápido de executar' }] },
    { id: 'Quais recursos?', header: 'Recursos', question: 'Quais recursos?', multiSelect: true, options: [{ label: 'Testes' }, { label: 'Lint' }, { label: 'CI' }] },
  ],
  options: [{ id: 'allow', label: 'Permitir', style: 'primary' }, { id: 'deny', label: 'Negar', style: 'danger' }],
};
const codexQuestion = {
  requestId: '21', permKind: 'question', toolName: 'Pergunta', title: 'O agente fez uma pergunta',
  questions: [
    { id: 'lang', header: 'Linguagem', question: 'Qual linguagem usar?', options: [{ label: 'Go', description: '' }, { label: 'Rust', description: 'memória segura' }], secret: false, allowOther: false },
    { id: 'api-token', header: 'Token', question: 'Cole o token da API', options: [], secret: true, allowOther: false },
    { id: 'nome do projeto', header: 'Nome', question: 'Nome do projeto?', options: [{ label: 'app' }], secret: false, allowOther: true },
  ],
  options: [{ id: 'allow', label: 'Responder', style: 'primary' }, { id: 'deny', label: 'Pular', style: 'danger' }],
};
const codexPermissions = {
  requestId: '30', permKind: 'permissions', toolName: 'Permissões', title: 'O agente pede permissões adicionais',
  input: { network: { enabled: true }, fileSystem: { write: ['C:\\Users\\u\\.cache'] } }, reason: 'baixar dependências',
  options: [{ id: 'allow', label: 'Conceder neste turno', style: 'primary' }, { id: 'always', label: 'Conceder nesta sessão', style: 'secondary' }, { id: 'deny', label: 'Negar', style: 'danger' }],
};
const ELICIT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Nome', description: 'Seu nome completo', minLength: 2, maxLength: 80 },
    email: { type: 'string', title: 'E-mail', format: 'email' },
    plan: { type: 'string', title: 'Plano', enum: ['free', 'pro'], enumNames: ['Grátis', 'Pro'] },
    size: { type: 'string', title: 'Tamanho', oneOf: [{ const: 's', title: 'Pequeno' }, { const: 'm', title: 'Médio' }] },
    seats: { type: 'integer', title: 'Assentos', minimum: 1, maximum: 50 },
    ratio: { type: 'number', title: 'Proporção' },
    agree: { type: 'boolean', title: 'Aceito os termos', default: false },
    newsletter: { type: 'boolean', title: 'Receber novidades', default: true },
    tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['a', 'b', 'c'] } },
    start: { type: 'string', title: 'Início', format: 'date' },
    'nota livre': { type: 'string', title: 'Observações' },
  },
  required: ['name', 'email', 'plan', 'seats', 'agree'],
};
const codexElicitation = {
  requestId: '44', permKind: 'elicitation', toolName: 'MCP billing', title: 'Confirme os dados da assinatura',
  schema: ELICIT_SCHEMA, input: null, reason: '',
  options: [{ id: 'allow', label: 'Enviar', style: 'primary' }, { id: 'deny', label: 'Recusar', style: 'danger' }, { id: 'abort', label: 'Cancelar', style: 'secondary' }],
};
const codexUrl = {
  requestId: '45', permKind: 'url', toolName: 'MCP github', title: 'Autorize o acesso ao GitHub',
  input: { url: 'https://github.com/login/device?user_code=ABCD-1234' }, reason: '',
  options: [{ id: 'allow', label: 'Abrir e continuar', style: 'primary' }, { id: 'deny', label: 'Recusar', style: 'danger' }],
};
const claudeOtherTool = {
  requestId: 'big', permKind: 'tool', toolName: 'mcp__db__query', title: 'mcp__db__query',
  input: { sql: 'SELECT 1;'.repeat(2000) }, reason: { type: 'rule', detail: 'ask rule' }, options: [OPT_CLAUDE[0], OPT_CLAUDE[2]],
};

const ALL_PERMS = { claudeBash, codexCommand, codexLegacyCommand, codexPatch, codexLegacyPatch, claudeEdit, claudeMultiEdit, claudeWrite, claudePlan, claudeQuestion, codexQuestion, codexPermissions, codexElicitation, codexUrl, claudeOtherTool };

// ---------------------------------------------------------------------------
// Tests

test('toIdentifier / surfaceIdFor produce safe, distinct ids', () => {
  assert.equal(toIdentifier('Qual linguagem?'), 'qual_linguagem');
  assert.equal(toIdentifier('Configuração do ação'), 'configuracao_do_acao');
  assert.equal(toIdentifier('123 abc'), '_123_abc');
  assert.equal(toIdentifier('???'), 'id');
  for (const raw of ['c3f1e2a0-7b1d-4c55', '7', '', 'a b', 'toolu_01AbC']) assert.match(surfaceIdFor('perm', raw), ID_RE);
  assert.notEqual(surfaceIdFor('perm', 'a-b'), surfaceIdFor('perm', 'a_b'));
  assert.notEqual(surfaceIdFor('perm', 'a__b'), surfaceIdFor('perm', 'a_b'));
  assert.equal(surfaceIdFor('perm', 'abc_1'), 'perm_abc_1');
});

const QUESTIONS = [
  { id: 'Qual linguagem?', header: 'Linguagem', question: 'Qual linguagem devo usar?', options: [{ label: 'TypeScript', description: 'Tipagem estática' }, { label: 'JavaScript' }] },
  { id: 'Quais recursos?', header: 'Recursos', question: 'Quais recursos incluir?', options: [{ label: 'Testes' }, { label: 'Lint' }, { label: 'Docker' }], multi_select: true, allow_free_text: true },
];

test('questionsToA2UI: two questions (single + multi with free text) validate', () => {
  const msgs = questionsToA2UI({ surfaceId: 'ask_req1', title: 'Configuração do projeto', questions: QUESTIONS, cancelLabel: 'Cancelar' });
  assertValid(msgs);
  const s = surfaceOf(msgs);
  assert.equal(s.surfaceId, 'ask_req1');
  const pickers = s.comps.filter((c) => c.component === 'ChoicePicker');
  assert.equal(pickers.length, 2);
  assert.equal(pickers[0].variant, 'mutuallyExclusive');
  assert.equal(pickers[1].variant, 'multipleSelection');
  assert.deepEqual(pickers[0].options.map((o) => o.value), ['TypeScript', 'JavaScript']);
  assert.ok(pickers[0].options[0].label.includes('Tipagem estática'), 'option description shown');
  const fields = s.comps.filter((c) => c.component === 'TextField');
  assert.equal(fields.length, 1);
  assert.equal(fields[0].label, 'Outra resposta');
  const submit = buttonFor(s, 'submit');
  assert.equal(submit.variant, 'primary');
  // context carries every answer path
  const ctxPaths = Object.values(submit.action.event.context).map((v) => v['@path']).sort();
  assert.deepEqual(ctxPaths, [pickers[0].value['@path'], pickers[1].value['@path'], fields[0].value['@path']].sort());
  // required only for the question with options and no free text
  assert.equal(submit['@checks'].length, 1);
  assert.equal(submit['@checks'][0].condition.args.value['@path'], pickers[0].value['@path']);
  assert.ok(buttonFor(s, 'cancel'));
  assert.ok(allText(s).includes('Qual linguagem devo usar?'));
  // ids derived from "Qual linguagem?" are safe and map back
  assert.deepEqual(questionMap(QUESTIONS), { q0_qual_linguagem: 'Qual linguagem?', q1_quais_recursos: 'Quais recursos?' });
  assert.ok(s.byId.has('q0_qual_linguagem_choice'));
});

test('questionsToA2UI round-trip: submit → answersFromAction with original ids', () => {
  const s = surfaceOf(questionsToA2UI({ surfaceId: 'ask_req2', questions: QUESTIONS }));
  const p0 = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'TypeScript'));
  const p1 = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'Docker'));
  const pt = pathOf(s, (c) => c.component === 'TextField' && c.label === 'Outra resposta');
  // nothing chosen yet: required check blocks submit
  assert.equal(click(s, 'submit').blocked.length, 1);
  const { action, blocked } = click(s, 'submit', { [p0]: ['TypeScript'], [p1]: ['Testes', 'Lint'], [pt]: '  Docker Compose  ' });
  assert.deepEqual(blocked, []);
  assert.deepEqual(answersFromAction(action, QUESTIONS), {
    'Qual linguagem?': ['TypeScript'],
    'Quais recursos?': ['Testes', 'Lint', 'Docker Compose'],
  });
  // fallback to action.dataModel when the context is missing
  assert.deepEqual(answersFromAction({ name: 'submit', context: {}, dataModel: s.dm }, QUESTIONS), {
    'Qual linguagem?': ['TypeScript'],
    'Quais recursos?': ['Testes', 'Lint', 'Docker Compose'],
  });
  assert.equal(answersFromAction({ name: 'cancel', context: {} }, QUESTIONS), null);
});

test('questionsToA2UI: free-text-only and secret questions', () => {
  const qs = [{ id: 'motivo', question: 'Por que?' }, { id: 'senha do banco', question: 'Senha', secret: true }];
  const msgs = questionsToA2UI({ surfaceId: 'ask_3', questions: qs, submitLabel: 'Responder' });
  assertValid(msgs);
  const s = surfaceOf(msgs);
  const fields = s.comps.filter((c) => c.component === 'TextField');
  assert.deepEqual(fields.map((f) => f.variant), ['longText', 'obscured']);
  assert.equal(s.comps.filter((c) => c.component === 'ChoicePicker').length, 0);
  assert.equal(buttonFor(s, 'submit')['@checks'], undefined);
  assert.equal(textOf(s, buttonFor(s, 'submit').child), 'Responder');
  const { action } = click(s, 'submit', { [fields[0].value['@path']]: 'porque sim', [fields[1].value['@path']]: ' s3cr3t ' });
  assert.deepEqual(answersFromAction(action, qs), { motivo: ['porque sim'], 'senha do banco': [' s3cr3t '] });
});

for (const [name, p] of Object.entries(ALL_PERMS)) {
  test(`permissionToA2UI(${name}: ${p.permKind}) validates; buttons match options`, () => {
    const msgs = permissionToA2UI(p);
    assertValid(msgs);
    const s = surfaceOf(msgs);
    assert.match(s.surfaceId, ID_RE);
    assert.ok(s.surfaceId.startsWith('perm_'));
    const btns = buttons(s);
    assert.deepEqual(btns.map((b) => b.action.event.name), p.options.map((o) => o.id));
    p.options.forEach((o, i) => {
      assert.equal(btns[i].variant, o.style === 'primary' ? 'primary' : 'default');
      assert.deepEqual(btns[i]['@metadata'], o.style === 'danger' ? { tone: 'danger' } : undefined);
      assert.equal(textOf(s, btns[i].child), o.label);
    });
    // the action row is the last child of root
    const root = s.byId.get('root');
    assert.equal(s.byId.get(root.children.at(-1)).component, 'Row');
  });
}

test('permission detail: commands in ```bash, title not duplicated, cwd/description/reason captions', () => {
  let s = surfaceOf(permissionToA2UI(claudeBash));
  assert.ok(textOf(s, 'detail').startsWith('```bash\nnpm test -- --watch=false\n```'));
  assert.ok(!s.byId.has('title'), 'redundant "Bash: <cmd>" title skipped');
  assert.ok(allText(s).includes('Run the test suite'));
  assert.ok(allText(s).includes('Bash(npm test:*)'), 'suggested rule shown');
  s = surfaceOf(permissionToA2UI(codexCommand));
  assert.ok(textOf(s, 'detail').includes('rm -rf dist/*.map'));
  assert.ok(allText(s).includes('E:\\projetos\\app'));
  assert.ok(textOf(s, 'reason').startsWith('Motivo: '));
  s = surfaceOf(permissionToA2UI(codexLegacyCommand));
  assert.ok(textOf(s, 'detail').includes(`bash -lc 'npm run build && echo '\\''ok'\\'''`));
});

test('permission detail: Codex patch as ```diff with path headers (v2 array and legacy map)', () => {
  let s = surfaceOf(permissionToA2UI(codexPatch));
  const d = textOf(s, 'detail');
  assert.ok(d.includes('**Alterar** `src/util.js`'));
  assert.ok(d.includes('```diff\n@@ -1,3 +1,3 @@\n-export const a = 1;\n+export const a = 2;'));
  assert.ok(d.includes('**Novo arquivo** `docs/NOTES.md`'));
  assert.ok(d.includes('````diff\n+# Notas'), 'fence longer than the ``` inside the added file');
  assert.ok(d.includes('+```js'));
  assert.ok(d.includes('**Excluir** `old.txt`') && d.includes('-conteúdo antigo'));
  assert.ok(!s.byId.has('title'), 'title equal to the path list is skipped');
  s = surfaceOf(permissionToA2UI(codexLegacyPatch));
  const d2 = textOf(s, 'detail');
  assert.ok(d2.includes('`src/a.rs` → `src/b.rs`'));
  assert.ok(d2.includes('+fn a() -> u8 { 1 }'));
  assert.ok(d2.includes('**Novo arquivo** `NEW.md`') && d2.includes('+hello'));
  assert.ok(allText(s).includes('Também concede escrita em `/repo`'));
});

test('permission detail: Claude Edit / MultiEdit / Write as diff-like fences', () => {
  let d = textOf(surfaceOf(permissionToA2UI(claudeEdit)), 'detail');
  assert.ok(d.includes('```diff\n-const port = 3000;\n+const port = Number(process.env.PORT) || 3000;\n```'));
  d = textOf(surfaceOf(permissionToA2UI(claudeMultiEdit)), 'detail');
  assert.ok(d.includes('@@ edição 2 (todas as ocorrências) @@\n-x\n-y\n+z'));
  d = textOf(surfaceOf(permissionToA2UI(claudeWrite)), 'detail');
  assert.ok(d.includes('**Escrever** `README.md`') && d.includes('+# Projeto\n+\n+Texto.'));
});

test('permission detail: plan as markdown, url, permissions JSON, truncated large input', () => {
  let s = surfaceOf(permissionToA2UI(claudePlan));
  assert.equal(textOf(s, 'detail'), claudePlan.input.plan);
  assert.ok(!s.byId.has('title'));
  s = surfaceOf(permissionToA2UI(codexUrl));
  assert.ok(textOf(s, 'detail').includes('`https://github.com/login/device?user_code=ABCD-1234`'));
  assert.ok(textOf(s, 'detail').includes('**github.com**'));
  assert.ok(textOf(s, 'title').includes('Autorize o acesso ao GitHub'));
  s = surfaceOf(permissionToA2UI(codexPermissions));
  assert.ok(textOf(s, 'detail').startsWith('```json\n{'));
  s = surfaceOf(permissionToA2UI(claudeOtherTool));
  const d = textOf(s, 'detail');
  assert.ok(d.length < 6200 && d.includes('caracteres omitidos') && d.endsWith('```'));
  assert.ok(textOf(s, 'reason').includes('ask rule'));
});

test('responseFromAction: plain decisions and unknown action', () => {
  const s = surfaceOf(permissionToA2UI(claudeBash));
  assert.deepEqual(responseFromAction(claudeBash, click(s, 'always').action), { decision: 'always' });
  assert.deepEqual(responseFromAction(codexCommand, { name: 'abort', context: {} }), { decision: 'abort' });
  assert.deepEqual(responseFromAction(claudePlan, { name: 'deny', context: {} }), { decision: 'deny' });
  assert.deepEqual(responseFromAction(codexUrl, click(surfaceOf(permissionToA2UI(codexUrl)), 'allow').action), { decision: 'allow' });
  assert.equal(responseFromAction(claudeBash, { name: 'submit', context: {} }), null);
  assert.equal(responseFromAction(claudeBash, { name: 'abort', context: {} }), null);
  assert.equal(responseFromAction(claudeBash, null), null);
});

test('responseFromAction(question, Claude): answers keyed by original ids, "Outra resposta" merged', () => {
  const s = surfaceOf(permissionToA2UI(claudeQuestion));
  const pLang = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'Python'));
  const pFeat = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'CI'));
  const others = s.comps.filter((c) => c.component === 'TextField' && c.label === 'Outra resposta');
  assert.equal(others.length, 2, 'Claude questions always offer "Outra resposta"');
  assert.equal(buttonFor(s, 'deny')['@checks'], undefined);
  const { action, blocked } = click(s, 'allow', { [pLang]: ['Rust'], [pFeat]: ['Testes', 'CI'], [others[1].value['@path']]: 'Benchmarks' });
  assert.deepEqual(blocked, []);
  assert.deepEqual(responseFromAction(claudeQuestion, action), {
    decision: 'allow',
    answers: { 'Qual linguagem?': ['Rust'], 'Quais recursos?': ['Testes', 'CI', 'Benchmarks'] },
  });
});

test('responseFromAction(question, Codex): required checks, secret, isOther', () => {
  const s = surfaceOf(permissionToA2UI(codexQuestion));
  const pLang = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'Go'));
  const pTok = pathOf(s, (c) => c.component === 'TextField' && c.variant === 'obscured');
  const pName = pathOf(s, (c) => c.component === 'ChoicePicker' && c.options.some((o) => o.value === 'app'));
  const pNameOther = s.comps.filter((c) => c.component === 'TextField' && c.label === 'Outra resposta');
  assert.equal(pNameOther.length, 1, 'only the isOther question gets "Outra resposta"');
  assert.deepEqual(click(s, 'allow').blocked.length, 1, '"lang" (options, no free text) is required');
  const { action, blocked } = click(s, 'allow', { [pLang]: ['Rust'], [pTok]: 'tok_123', [pName]: [], [pNameOther[0].value['@path']]: 'minha-workspace' });
  assert.deepEqual(blocked, []);
  assert.deepEqual(responseFromAction(codexQuestion, action), {
    decision: 'allow',
    answers: { lang: ['Rust'], 'api-token': ['tok_123'], 'nome do projeto': ['minha-workspace'] },
  });
  assert.equal(responseFromAction(codexQuestion, click(s, 'deny').action).decision, 'deny');
});

test('elicitation: form built from schema (string/email/enum/oneOf/integer/number/boolean/array/date)', () => {
  const s = surfaceOf(permissionToA2UI(codexElicitation));
  const byLabel = (l) => s.comps.find((c) => c.label === l);
  assert.equal(byLabel('Nome *').component, 'TextField');
  assert.equal(byLabel('E-mail *').placeholder, 'nome@exemplo.com');
  assert.equal(byLabel('Plano *').component, 'ChoicePicker');
  assert.deepEqual(byLabel('Plano *').options, [{ label: 'Grátis', value: 'free' }, { label: 'Pro', value: 'pro' }]);
  assert.equal(byLabel('Tamanho').variant, 'mutuallyExclusive');
  assert.equal(byLabel('Assentos *').variant, 'number');
  assert.ok(byLabel('Assentos *').placeholder.includes('entre 1 e 50'));
  assert.equal(byLabel('Proporção').variant, 'number');
  assert.equal(byLabel('Aceito os termos').component, 'CheckBox');
  assert.equal(byLabel('Tags').variant, 'multipleSelection');
  assert.equal(byLabel('Início').component, 'DateTimeInput');
  assert.ok(allText(s).includes('Seu nome completo'));
  assert.ok(textOf(s, 'title').includes('Confirme os dados da assinatura'));
  const send = buttonFor(s, 'allow');
  const calls = send['@checks'].map((c) => c.condition['@call']);
  assert.equal(calls.filter((c) => c === 'required').length, 4, 'name, email, plan, seats (boolean excluded)');
  assert.ok(calls.includes('email') && calls.includes('length'));
  assert.equal(buttonFor(s, 'deny')['@checks'], undefined);
  assert.equal(buttonFor(s, 'abort')['@checks'], undefined);
  assert.equal(readPointer(s.dm, byLabel('Receber novidades').value['@path']), true, 'boolean default applied');
});

test('elicitation round-trip: values typed per schema, empty optionals omitted', () => {
  const s = surfaceOf(permissionToA2UI(codexElicitation));
  const path = (l) => s.comps.find((c) => c.label === l).value['@path'];
  const before = click(s, 'allow');
  assert.equal(before.blocked.length, 6, 'required (4) + email + length(min 2) fail while empty');
  const { action, blocked } = click(s, 'allow', {
    [path('Nome *')]: 'Ana Souza',
    [path('E-mail *')]: 'ana@exemplo.com',
    [path('Plano *')]: ['pro'],
    [path('Tamanho')]: ['m'],
    [path('Assentos *')]: '3',
    [path('Aceito os termos')]: true,
    [path('Tags')]: ['a', 'c'],
    [path('Início')]: '2026-12-24',
  });
  assert.deepEqual(blocked, []);
  assert.deepEqual(responseFromAction(codexElicitation, action), {
    decision: 'allow',
    values: { name: 'Ana Souza', email: 'ana@exemplo.com', plan: 'pro', size: 'm', seats: 3, agree: true, newsletter: true, tags: ['a', 'c'], start: '2026-12-24' },
  });
  // decline / cancel still map to the option ids
  assert.equal(responseFromAction(codexElicitation, click(s, 'abort').action).decision, 'abort');
});

test('schemaToA2UI / valuesFromAction (standalone, numeric enum, pt-BR decimal, cancel)', () => {
  const schema = {
    type: 'object',
    properties: {
      nivel: { type: 'integer', title: 'Nível', enum: [1, 2, 3] },
      taxa: { type: 'number', title: 'Taxa' },
      'cor favorita': { type: 'string', title: 'Cor' },
      lista: { type: 'array', items: { type: 'string' }, title: 'Itens' },
      quando: { type: 'string', format: 'date-time', title: 'Quando' },
    },
    required: ['nivel'],
  };
  const msgs = schemaToA2UI(schema, { surfaceId: 'form_1', title: 'Ajustes', submitLabel: 'Salvar' });
  assertValid(msgs);
  const s = surfaceOf(msgs);
  assert.equal(textOf(s, buttonFor(s, 'submit').child), 'Salvar');
  const path = (l) => s.comps.find((c) => c.label === l).value['@path'];
  assert.equal(s.comps.find((c) => c.label === 'Quando').enableTime, true);
  const { action } = click(s, 'submit', { [path('Nível *')]: ['2'], [path('Taxa')]: '1,5', [path('Cor')]: '', [path('Itens')]: 'um\n\n dois \n', [path('Quando')]: '2026-12-24T10:30' });
  assert.deepEqual(valuesFromAction(action, schema), { nivel: 2, taxa: 1.5, lista: ['um', 'dois'], quando: '2026-12-24T10:30' });
  assert.equal(valuesFromAction({ name: 'cancel', context: {} }, schema), null);
  assertValid(schemaToA2UI({ type: 'object', properties: {} }, {}));
});

test('surface ids are unique per request and component ids never collide', () => {
  const ids = new Set(Object.values(ALL_PERMS).map((p) => surfaceOf(permissionToA2UI(p)).surfaceId));
  assert.equal(ids.size, Object.keys(ALL_PERMS).length);
  const clash = [{ id: 'a', question: 'A', options: [{ label: 'x' }], allow_free_text: true }, { id: 'a', question: 'B', options: [{ label: 'x' }, { label: 'x' }] }];
  const msgs = questionsToA2UI({ surfaceId: 's', questions: clash });
  assertValid(msgs);
  assert.deepEqual(surfaceOf(msgs).comps.filter((c) => c.component === 'ChoicePicker')[1].options, [{ label: 'x', value: 'x' }]);
});

console.log(`\n${passed} passed, ${failures} failed`);
if (failures) process.exitCode = 1;

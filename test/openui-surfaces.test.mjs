import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { createParser } from '@openuidev/react-lang';
import openUi from '../src/main/providers/openui-instructions.json' with { type: 'json' };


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
  input: { plan: '## Plano\n\n1. Criar `convert.js`\n2. Escrever testes\n3. Rodar `node test/openui-surfaces.test.mjs`' },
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


test('OpenUI renders agent requests and preserves provider replies', async (t) => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom' });
  globalThis.window = { api: {} };
  t.after(async () => { delete globalThis.window; await vite.close(); });
  const { OpenUiForm, formLibrary } = await vite.ssrLoadModule('/src/features/chat/OpenUiForm.tsx');
  const { default: OpenUiVisual, chatVisualLibrary } = await vite.ssrLoadModule('/src/features/chat/OpenUiVisual.tsx');
  const { answersFromAction, permissionToOpenUi, questionsToOpenUi, responseFromAction } = await vite.ssrLoadModule('/src/features/chat/openui-requests.js');
  const render = (request) => renderToStaticMarkup(createElement(OpenUiForm, {
    ...request, view: { state: {} }, readOnly: false, onAction() {}, onError() {},
  }));
  const parse = (source) => createParser(formLibrary.toJSONSchema(), formLibrary.root).parse(source);
  const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#x27;');
  await t.test('the shared Markdown example parses and renders with the chat catalog', () => {
    const fence = String.fromCharCode(96).repeat(3);
    const source = openUi.instructions.split(fence + 'openui\n')[1]?.split('\n' + fence)[0];
    assert.ok(source);
    const parsed = createParser(chatVisualLibrary.toJSONSchema(), chatVisualLibrary.root).parse(source);
    assert.deepEqual(parsed.meta.errors, []);
    assert.match(renderToStaticMarkup(createElement(OpenUiVisual, { source, streaming: false })), /Progress.*Done.*8/);
  });


  for (const [name, permission] of Object.entries(ALL_PERMS)) {
    await t.test(`renders the ${name} request in OpenUI`, () => {
      const request = permissionToOpenUi(permission);
      const parsed = parse(request.source);
      assert.equal(parsed.root?.typeName, 'Form');
      assert.deepEqual(parsed.meta.errors, []);
      const html = render(request);
      for (const option of permission.options) assert.ok(html.includes(escape(option.label)), option.label);
      assert.equal(responseFromAction(permission, { name: 'unknown' }), null);
      if (!['question', 'elicitation'].includes(permission.permKind))
        assert.deepEqual(responseFromAction(permission, { name: 'allow' }), { decision: 'allow' });
    });
  }

  await t.test('workspace_ui questions preserve original ids, descriptions and alternative answers', () => {
    const questions = [{ id: 'quais detalhes?', header: 'Detalhes', question: 'O que incluir?', multi_select: true,
      allow_free_text: true, options: [{ label: 'Testes', description: 'Testes unitários' }, { label: 'Docs' }] }];
    const request = questionsToOpenUi({ title: 'Confirme', questions });
    const parsed = parse(request.source);
    assert.deepEqual(parsed.meta.errors, []);
    const fields = parsed.root.props.children;
    const choice = fields.find((field) => field.typeName === 'ChoiceGroup');
    const other = fields.find((field) => field.typeName === 'InputField');
    const html = render(request);
    assert.match(html, /Testes unitários/);
    assert.match(html, /type="checkbox"/);
    assert.deepEqual(answersFromAction({ name: 'submit', context: {
      [choice.props.name]: ['Testes', 'Docs'], [other.props.name]: ' Relatório ',
    } }, questions), { 'quais detalhes?': ['Testes', 'Docs', 'Relatório'] });
    assert.equal(answersFromAction({ name: 'cancel' }, questions), null);
  });

  await t.test('Codex required options and secret answers keep their behavior', () => {
    const request = permissionToOpenUi(codexQuestion);
    const html = render(request);
    assert.match(html, /type="password"/);
    assert.match(html, /disabled[^>]*>Responder<\/button>/);
    assert.match(html, /Escolha uma opção/);
    assert.deepEqual(request.validate('deny', () => undefined), []);
    assert.deepEqual(responseFromAction(codexQuestion, { name: 'allow', context: {
      q0_lang_choice: ['Rust'], q1_api_token_text: '  segredo  ', q2_nome_do_projeto_text: 'Portal',
    } }), { decision: 'allow', answers: { lang: ['Rust'], 'api-token': ['  segredo  '], 'nome do projeto': ['Portal'] } });
  });

  await t.test('MCP elicitation validates required fields and returns typed values', () => {
    const request = permissionToOpenUi(codexElicitation);
    const fields = {
      f0_name: 'Ada', f1_email: 'ada@example.com', f2_plan: ['pro'], f3_size: ['m'], f4_seats: '5',
      f5_ratio: '1,25', f6_agree: true, f7_newsletter: false, f8_tags: ['a', 'c'], f9_start: '2026-11-10',
    };
    assert.ok(request.validate('allow', () => undefined).length > 0);
    assert.deepEqual(request.validate('allow', (key) => fields[key]), []);
    assert.deepEqual(responseFromAction(codexElicitation, { name: 'allow', context: fields }),
      { decision: 'allow', values: { name: 'Ada', email: 'ada@example.com', plan: 'pro', size: 'm', seats: 5,
        ratio: 1.25, agree: true, newsletter: false, tags: ['a', 'c'], start: '2026-11-10' } });
  });

  await t.test('plans and diffs retain their Markdown detail', () => {
    assert.match(render(permissionToOpenUi(claudePlan)), /<h2>Plano<\/h2>/);
    const patch = render(permissionToOpenUi(codexPatch));
    assert.match(patch, /src\/util\.js/);
    assert.match(patch, /docs\/NOTES\.md/);
    assert.match(patch, /old\.txt/);
  });
});

// Unit tests for the A2UI v1.0 model layer (src/renderer/a2ui/model.js).
// Run with: node test/a2ui-model.test.mjs
import assert from 'node:assert/strict';

// model.js is an ES module inside a CommonJS package (no "type" in package.json); silence
// only Node's MODULE_TYPELESS_PACKAGE_JSON notice, keep every other warning.
const printWarning = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.code !== 'MODULE_TYPELESS_PACKAGE_JSON') for (const l of printWarning) l(w); });
const {
  getPointer, setPointer, deletePointer, parsePointer, joinPointer,
  normalizeMessages, validateMessages, resolveDynamic, makeScope, resolvePath, interpolate,
  evaluateChecks, evaluateCheckResults, resolveActionContext, toBoolean, formatDateValue,
  SurfaceStore, SurfaceState, BASIC_CATALOG_ID,
} = await import('../src/renderer/src/a2ui/model.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (e) {
    failed++;
    process.exitCode = 1;
    console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`);
  }
}
const spaces = (s) => String(s).replace(/\s/g, ' '); // Intl uses NBSP in currency output

// The minimal survey example from the v1.0 notes (hand-checked against the spec).
const SURVEY = [
  { version: '1.0', createSurface: { surfaceId: 'survey_1', catalogId: BASIC_CATALOG_ID, dataModel: { answers: { choice: [], comment: '' } } } },
  { version: '1.0', updateComponents: { surfaceId: 'survey_1', components: [
    { id: 'root', component: 'Column', children: ['title', 'q_choice', 'q_text', 'submit_btn'] },
    { id: 'title', component: 'Text', text: '## Quick survey' },
    { id: 'q_choice', component: 'ChoicePicker', label: 'How often do you use the app?', variant: 'mutuallyExclusive',
      options: [{ label: 'Daily', value: 'daily' }, { label: 'Weekly', value: 'weekly' }, { label: 'Rarely', value: 'rarely' }],
      value: { '@path': '/answers/choice' } },
    { id: 'q_text', component: 'TextField', label: 'Anything else?', variant: 'longText', value: { '@path': '/answers/comment' } },
    { id: 'submit_btn', component: 'Button', child: 'submit_label', variant: 'primary',
      action: { event: { name: 'submit_survey', context: { choice: { '@path': '/answers/choice' }, comment: { '@path': '/answers/comment' } } } },
      '@checks': [{ condition: { '@call': 'required', args: { value: { '@path': '/answers/choice' } } }, message: 'Pick an option' }] },
    { id: 'submit_label', component: 'Text', text: 'Submit' },
  ] } },
];

console.log('a2ui model');

test('JSON Pointer get/set/delete', () => {
  assert.deepEqual(parsePointer('/a~1b/c~0d'), ['a/b', 'c~d']);
  assert.deepEqual(parsePointer('/'), []);
  let m = {};
  m = setPointer(m, '/user/name', 'Ana');
  m = setPointer(m, '/items/0/title', 'x'); // creates an array for a numeric token
  assert.deepEqual(m, { user: { name: 'Ana' }, items: [{ title: 'x' }] });
  m = setPointer(m, '/items/-', { title: 'y' });
  assert.equal(getPointer(m, '/items/1/title'), 'y');
  assert.equal(getPointer(m, '/items/9/title'), undefined);
  assert.equal(getPointer(m, '/user/name/length'), undefined, 'no walking into primitives');
  assert.equal(getPointer(m, '/'), m);
  m = deletePointer(m, '/items/0');
  assert.deepEqual(m.items, [{ title: 'y' }], 'array delete splices');
  m = deletePointer(m, '/user/name');
  assert.deepEqual(m.user, {});
  assert.deepEqual(setPointer(m, '/', { z: 1 }), { z: 1 }, 'root replace');
  assert.throws(() => setPointer({}, '/__proto__/x', 1), /proibida/);
  assert.equal({}.x, undefined);
  assert.equal(joinPointer('/items', 3, 'a/b'), '/items/3/a~1b');
});

test('normalizeMessages: v0.8 sample', () => {
  const v08 = [
    { beginRendering: { surfaceId: 'main', root: 'main_col' } },
    { surfaceUpdate: { surfaceId: 'main', components: [
      { id: 'main_col', component: { Column: { children: { explicitList: ['title', 'name', 'pick', 'items', 'send'] }, distribution: 'start' } } },
      { id: 'title', component: { Text: { text: { literalString: 'Reserva' }, usageHint: 'h2' } } },
      { id: 'name', weight: 1, component: { TextField: { label: { literalString: 'Nome' }, text: { path: '/form/name', literalString: 'Fulano' }, textFieldType: 'shortText' } } },
      { id: 'pick', component: { MultipleChoice: { selections: { path: '/form/tags' }, maxAllowedSelections: 2,
        options: [{ label: { literalString: 'A' }, value: 'a' }, { label: { literalString: 'B' }, value: 'b' }] } } },
      { id: 'items', component: { List: { children: { template: { componentId: 'item_text', dataBinding: '/rows' } } } } },
      { id: 'item_text', component: { Text: { text: { path: 'label' } } } },
      { id: 'send', component: { Button: { child: 'send_label', primary: true,
        action: { name: 'book', context: [{ key: 'who', value: { path: '/form/name' } }, { key: 'fixed', value: { literalNumber: 2 } }] } } } },
      { id: 'send_label', component: { Text: { text: { literalString: 'Enviar' } } } },
    ] } },
    { dataModelUpdate: { surfaceId: 'main', contents: [
      { key: 'rows', valueMap: [{ key: '0', valueMap: [{ key: 'label', valueString: 'um' }] }] },
      { key: 'count', valueNumber: 3 },
    ] } },
  ];
  const out = normalizeMessages(v08);
  assert.equal(out[0].createSurface.surfaceId, 'main');
  assert.equal(out[0]._a2uiImplicit, true);
  const wrap = out.find((m) => m.updateComponents && m.updateComponents.components.some((c) => c.id === 'root'));
  assert.deepEqual(wrap.updateComponents.components[0], { id: 'root', component: 'Column', children: ['main_col'] });
  const comps = Object.fromEntries(out.find((m) => m.updateComponents && m.updateComponents.components.length > 1).updateComponents.components.map((c) => [c.id, c]));
  assert.deepEqual(comps.main_col.children, ['title', 'name', 'pick', 'items', 'send']);
  assert.equal(comps.main_col.justify, 'start');
  assert.equal(comps.title.text, '## Reserva');
  assert.equal(comps.title.variant, undefined);
  assert.deepEqual(comps.name.value, { '@path': '/form/name' });
  assert.equal(comps.name.label, 'Nome');
  assert.equal(comps.name.weight, 1);
  assert.equal(comps.pick.component, 'ChoicePicker');
  assert.equal(comps.pick.variant, 'multipleSelection');
  assert.deepEqual(comps.pick.value, { '@path': '/form/tags' });
  assert.deepEqual(comps.pick.options[0], { label: 'A', value: 'a' });
  assert.deepEqual(comps.items.children, { componentId: 'item_text', path: '/rows' });
  assert.deepEqual(comps.item_text.text, { '@path': 'label' });
  assert.equal(comps.send.variant, 'primary');
  assert.deepEqual(comps.send.action, { event: { name: 'book', context: { who: { '@path': '/form/name' }, fixed: 2 } } });
  const init = out.find((m) => m._a2uiIfMissing);
  assert.deepEqual(init.updateDataModel, { surfaceId: 'main', path: '/form/name', value: 'Fulano' });
  assert.deepEqual(validateMessages(out), [], 'converted v0.8 validates');
  // Applying it gives a working state (rows map converted, initialiser applied).
  const store = new SurfaceStore();
  for (const m of out) { const r = store.apply(m); assert.ok(!r || !r.error, JSON.stringify(r && r.error)); }
  const st = store.get('main');
  assert.equal(st.getData('/form/name'), 'Fulano');
  assert.equal(st.getData('/count'), 3);
  assert.equal(st.getData('label', makeScope(null, '/rows/0', 0)), 'um');
  // A second batch on the same host must not re-create the surface.
  const again = normalizeMessages([{ surfaceUpdate: { surfaceId: 'main', components: [] } }], { knownSurfaces: new Set(['main']) });
  assert.ok(!again.some((m) => m.createSurface));
});

test('normalizeMessages: v0.9 sample + JSONL text', () => {
  const v09 = [
    { version: 'v0.9', createSurface: { surfaceId: 's9', catalogId: 'https://a2ui.org/specification/v0_9/standard_catalog.json' } },
    { version: 'v0.9', updateComponents: { surfaceId: 's9', components: [
      { id: 'root', component: 'Column', children: ['h', 'email', 'ok'] },
      { id: 'h', component: 'Text', text: { path: '/title' }, variant: 'h1' },
      { id: 'email', component: 'TextField', label: 'E-mail', value: { path: '/email' }, accessibility: { label: 'Seu e-mail' },
        checks: [{ condition: { call: 'email', args: { value: { path: '/email' } }, returnType: 'boolean' }, message: 'E-mail inválido' }] },
      { id: 'ok', component: 'Button', child: 'h', action: { event: { name: 'go', context: { e: { path: '/email' } } } } },
    ] } },
    { version: 'v0.9', updateDataModel: { surfaceId: 's9', path: '/gone' } },
  ];
  const out = normalizeMessages(v09);
  assert.ok(out.every((m) => m.version === '1.0'));
  const c = Object.fromEntries(out[1].updateComponents.components.map((x) => [x.id, x]));
  assert.deepEqual(c.h.text, { '@call': 'formatString', args: { value: '# ${/title}' } });
  assert.deepEqual(c.email.value, { '@path': '/email' });
  assert.deepEqual(c.email['@accessibility'], { label: 'Seu e-mail' });
  assert.equal(c.email.checks, undefined);
  assert.deepEqual(c.email['@checks'][0].condition, { '@call': 'email', args: { value: { '@path': '/email' } } });
  assert.deepEqual(c.ok.action.event.context, { e: { '@path': '/email' } });
  assert.deepEqual(out[2].updateDataModel, { surfaceId: 's9', path: '/gone', value: null }, 'v0.9 delete = missing value');
  assert.deepEqual(validateMessages(out), []);

  const errors = [];
  const jsonl = '```json\n' + SURVEY.map((m) => JSON.stringify(m)).join('\n') + '\n```';
  assert.equal(normalizeMessages(jsonl, { errors }).length, 2);
  assert.equal(errors.length, 0);
  const broken = normalizeMessages(`${JSON.stringify(SURVEY[0])}\n{"version":"1.0","updateComponents":`, { errors });
  assert.equal(broken.length, 1);
  assert.equal(errors[0].code, 'PARSE_ERROR');
});

test('validateMessages: dangling child, missing root, unknown type, bad ids', () => {
  const msgs = [
    { version: '1.0', createSurface: { surfaceId: 'bad', components: [
      { id: 'main', component: 'Column', children: ['ghost', 'w'] },
      { id: 'w', component: 'Widget' },
      { id: 'my-card', component: 'Card', child: 'main' },
      { id: 'w', component: 'Text' },
    ] } },
  ];
  const errs = validateMessages(msgs);
  const has = (re) => errs.some((e) => re.test(e.message));
  assert.ok(has(/Nenhum componente tem id "root"/), 'missing root');
  assert.ok(has(/inexistente "ghost"/), 'dangling child');
  assert.ok(has(/desconhecido "Widget"/), 'unknown type');
  assert.ok(has(/id inválido "my-card"/), 'invalid id');
  assert.ok(has(/id duplicado "w"/), 'duplicate id');
  assert.ok(errs.every((e) => e.code === 'VALIDATION_FAILED' && e.surfaceId === 'bad'));
  const dangling = errs.find((e) => /ghost/.test(e.message));
  assert.equal(dangling.path, '/components/0/children/0');

  const more = validateMessages([
    { version: '1.0', createSurface: { surfaceId: 'x', components: [
      { id: 'root', component: 'Column', children: ['loop'] },
      { id: 'loop', component: 'Card', child: 'root' },
      { id: 'tf', component: 'TextField', label: 'a' },
      { id: 'b', component: 'Button', child: 'tf', action: { event: {} }, '@checks': [{ condition: { '@call': 'nope' } }] },
    ] } },
    { version: '1.0', updateDataModel: { surfaceId: 'x', path: 'no/slash' } },
  ]);
  const hasM = (re) => more.some((e) => re.test(e.message));
  assert.ok(hasM(/circular/), 'cycle');
  assert.ok(hasM(/TextField "tf": propriedade obrigatória "value"/), 'missing required prop');
  assert.ok(hasM(/"action" deve ser/), 'bad action');
  assert.ok(hasM(/Função desconhecida "nope"/), 'unknown function');
  assert.ok(hasM(/"value" é obrigatório/), 'updateDataModel without value');
  assert.ok(hasM(/JSON Pointer/), 'bad path');

  // Components from earlier batches count when a store is given.
  const store = new SurfaceStore();
  store.apply(SURVEY[0]);
  store.apply(SURVEY[1]);
  assert.deepEqual(validateMessages([{ version: '1.0', updateComponents: { surfaceId: 'survey_1', components: [{ id: 'title', component: 'Text', text: 'Hi' }] } }], { store }), []);
});

test('dynamic values: paths, templates, @index, formatString', () => {
  const model = { user: { name: 'Ana' }, n: 1234.5, items: [{ name: 'x', qty: 2 }, { name: 'y', qty: 1 }], tags: ['a', 'b'] };
  const scope = makeScope(null, '/items/1', 1);
  const ctx = { model, scope };
  assert.equal(resolveDynamic('lit', ctx), 'lit');
  assert.equal(resolveDynamic({ '@path': '/user/name' }, ctx), 'Ana');
  assert.equal(resolveDynamic({ '@path': 'name' }, ctx), 'y', 'template-relative');
  assert.equal(resolvePath('qty', scope), '/items/1/qty');
  assert.equal(resolvePath('name', null), '/name');
  assert.equal(resolveDynamic({ '@path': '' }, { model, scope: makeScope(null, '/tags/0', 0) }), 'a', 'item itself');
  assert.equal(resolveDynamic({ '@call': '@index', args: { offset: 1 } }, ctx), 2);
  const errs = [];
  assert.equal(resolveDynamic({ '@call': '@index' }, { model, report: (e) => errs.push(e) }), undefined);
  assert.equal(errs[0].code, 'EXPRESSION_ERROR');
  assert.deepEqual(resolveDynamic({ '@@path': 'literal', k: { '@path': '/n' } }, ctx), { '@path': 'literal', k: 1234.5 });
  const fs = (value) => resolveDynamic({ '@call': 'formatString', args: { value } }, ctx);
  assert.equal(fs('Olá, ${/user/name}! Item ${name} (#${@index(offset: 1)})'), 'Olá, Ana! Item y (#2)');
  assert.equal(fs('Total: ${formatNumber(value: ${/n}, decimals: 2)}'), 'Total: 1.234,50');
  assert.equal(fs('Literal \\${/user/name}'), 'Literal ${/user/name}');
  assert.equal(fs('${/tags}'), '["a","b"]');
  assert.equal(fs('${/missing}|'), '|');
  assert.equal(interpolate('${pluralize(value: ${qty}, one: \'item\', other: \'itens\')}', ctx), 'item');
  assert.equal(spaces(resolveDynamic({ '@call': 'formatCurrency', args: { value: { '@path': '/n' }, currency: 'BRL' } }, ctx)), 'R$ 1.234,50');
  assert.equal(resolveDynamic({ '@call': 'pluralize', args: { value: 0, one: 'um', other: 'vários' } }, ctx), 'vários');
  assert.equal(resolveDynamic({ '@call': 'pluralize', args: { value: 5, one: 'um', other: 'vários' } }, ctx), 'vários');
  assert.equal(formatDateValue('2026-01-16', 'dd/MM/yyyy'), '16/01/2026');
  assert.equal(formatDateValue('2026-01-16T14:30:00', "EEEE, d 'de' MMMM 'às' HH:mm"), 'sexta-feira, 16 de janeiro às 14:30');
  assert.equal(resolveDynamic({ '@call': 'and', args: { values: [true, { '@call': 'required', args: { value: 'x' } }] } }, ctx), true);
  assert.equal(resolveDynamic({ '@call': 'or', args: { values: [false, 'no'] } }, ctx), false);
  assert.equal(resolveDynamic({ '@call': 'not', args: { value: { '@call': 'email', args: { value: 'bad' } } } }, ctx), true);
  assert.equal(toBoolean('TRUE'), true);
  assert.equal(toBoolean(0), false);
  assert.equal(toBoolean([]), false);
});

test('@checks evaluation', () => {
  const model = { a: [], s: '', mail: 'ana@x.com', n: '15', code: 'AB12' };
  const ctx = { model };
  const req = (path, message) => ({ condition: { '@call': 'required', args: { value: { '@path': path } } }, message });
  assert.deepEqual(evaluateChecks([req('/a', 'Escolha'), req('/s')], ctx), ['Escolha', 'Campo obrigatório.']);
  assert.deepEqual(evaluateChecks([req('/mail', 'x')], ctx), []);
  assert.deepEqual(evaluateChecks([{ condition: { '@call': 'email', args: { value: { '@path': '/mail' } } } }], ctx), []);
  assert.deepEqual(evaluateChecks([{ condition: { '@call': 'length', args: { value: { '@path': '/code' }, min: 5 } } }], ctx), ['Deve ter pelo menos 5 caracteres.']);
  assert.deepEqual(evaluateChecks([{ condition: { '@call': 'numeric', args: { value: { '@path': '/n' }, min: 1, max: 10 } } }], ctx), ['Deve estar entre 1 e 10.']);
  assert.deepEqual(evaluateChecks([{ condition: { '@call': 'regex', args: { value: { '@path': '/code' }, pattern: '^[A-Z]{2}\\d{2}$' } } }], ctx), []);
  const errs = [];
  const unsafe = evaluateCheckResults([{ condition: { '@call': 'regex', args: { value: 'aaa', pattern: '(a+)+$' } } }], { model, report: (e) => errs.push(e) });
  assert.equal(unsafe[0].valid, false);
  assert.equal(errs[0].code, 'EXPRESSION_ERROR');
  assert.deepEqual(evaluateChecks([{ condition: { '@call': 'and', args: { values: [req('/mail').condition, req('/a').condition] } }, message: 'Preencha tudo' }], ctx), ['Preencha tudo']);
  assert.deepEqual(evaluateChecks([{ condition: { '@path': '/flag' }, message: 'flag' }], { model: { flag: { valid: false, message: 'do modelo' } } }), ['do modelo']);
});

test('spec survey example: validates and round-trips through SurfaceState', () => {
  const msgs = normalizeMessages(SURVEY);
  assert.deepEqual(msgs, SURVEY, 'v1.0 input is left unchanged');
  assert.deepEqual(validateMessages(msgs), []);
  const store = new SurfaceStore();
  for (const m of msgs) assert.equal(store.apply(m).error, undefined);
  const st = store.get('survey_1');
  assert.ok(st instanceof SurfaceState && st.hasRoot);
  const btn = st.components.get('submit_btn');
  assert.deepEqual(st.checks(btn['@checks']), ['Pick an option']);
  st.setData('/answers/choice', ['weekly']);
  st.setData('/answers/comment', 'Love it');
  assert.deepEqual(st.checks(btn['@checks']), []);
  assert.deepEqual(st.resolveActionContext(btn), { choice: ['weekly'], comment: 'Love it' });
  assert.deepEqual(resolveActionContext(btn, st.context()), { choice: ['weekly'], comment: 'Love it' });
  // Lifecycle errors come from the store.
  assert.equal(store.apply(SURVEY[0]).error.code, 'INTEGRITY_ERROR');
  assert.equal(store.apply({ version: '1.0', updateDataModel: { surfaceId: 'nope', value: 1 } }).error.code, 'SURFACE_NOT_FOUND');
  assert.equal(store.apply({ version: '1.0', callRendererFunction: { functionCallId: 'c1', callFunction: { '@call': 'now' } } }).error.code, 'UNSUPPORTED');
  store.apply({ version: '1.0', updateDataModel: { surfaceId: 'survey_1', path: '/answers/comment', value: null } });
  assert.deepEqual(st.dataModel.answers, { choice: ['weekly'] });
  store.apply({ version: '1.0', updateDataModel: { surfaceId: 'survey_1', value: { fresh: true } } });
  assert.deepEqual(st.dataModel, { fresh: true });
  assert.equal(store.apply({ version: '1.0', deleteSurface: { surfaceId: 'survey_1' } }).type, 'deleteSurface');
  assert.equal(store.has('survey_1'), false);
});

test('catalog examples validate', () => {
  const ex1 = [{ version: '1.0', createSurface: { surfaceId: 'main', catalogId: BASIC_CATALOG_ID, components: [
    { id: 'root', component: 'Column', children: ['repField', 'valueField'] },
    { id: 'repField', component: 'TextField', label: 'Representative', value: { '@path': '/form/rep' }, placeholder: 'Enter name' },
    { id: 'valueField', component: 'TextField', label: 'Deal Value', value: { '@path': '/form/value' }, placeholder: '0.00', variant: 'number',
      '@checks': [{ condition: { '@call': 'required', args: { value: { '@path': '/form/value' } } }, message: 'Deal value is required.' }] },
  ], dataModel: { form: { rep: 'John Doe', value: 1500.0 } } } }];
  const ex2 = [{ version: '1.0', createSurface: { surfaceId: 'main2', catalogId: BASIC_CATALOG_ID, components: [
    { id: 'root', component: 'Card', child: 'breedList' },
    { id: 'breedList', component: 'List', children: { path: '/breeds', componentId: 'breedTemplate' }, direction: 'horizontal' },
    { id: 'breedTemplate', component: 'Image', url: { '@path': 'url' } },
  ], dataModel: { breeds: [{ url: 'https://example.com/poodle.jpg' }] } } }];
  assert.deepEqual(validateMessages(normalizeMessages(ex1)), []);
  assert.deepEqual(validateMessages(normalizeMessages(ex2)), []);
});

console.log(`${failed ? 'FAIL' : 'ok'}: ${passed} passed, ${failed} failed`);

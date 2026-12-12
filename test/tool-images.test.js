'use strict';
// Images a model reads through tools: extraction from each provider's result shapes,
// thumbnailing, the transcript-data split (inline vs. tool-details store) and the
// session reducer carrying `images` onto the tool part.
// Run with: node test/tool-images.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractImages, imagesFor, withThumbs, inputPath, isImagePath, parseDataUrl } = require('../src/main/tool-images');
const { separateResult, separateItems } = require('../src/main/transcript-data');
const { resultImages } = require('../src/main/providers/api');
const { CodexProvider } = require('../src/main/providers/codex');
const { SessionManager } = require('../src/main/session-manager');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n${e.stack || e}`); process.exitCode = 1; }
}

const thumb = (src) => (typeof src === 'string' && src.length ? `data:image/png;base64,THUMB:${src.slice(0, 24)}` : null);

(async () => {
  console.log('Extração de imagens de resultados');
  await test('Claude: bloco image com source base64 vira kind data + thumb', () => {
    const imgs = imagesFor([{ type: 'text', text: 'ok' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], {}, thumb);
    assert.strictEqual(imgs.length, 1);
    assert.strictEqual(imgs[0].kind, 'data');
    assert.strictEqual(imgs[0].mime, 'image/png');
    assert.ok(imgs[0].thumb.startsWith('data:image/'));
    const result = separateResult('', null, (_id, body) => {
      assert.strictEqual(body.images[0].original, 'data:image/png;base64,AAAA');
    }, imgs);
    assert.ok(result.detailId);
    assert.ok(!('original' in result.images[0]), 'o original fica apenas nos detalhes');
    assert.strictEqual(result.images[0].thumb, imgs[0].thumb);
  });
  await test('Codex: inputImage com data URL e contentItems com bloco image', () => {
    assert.deepStrictEqual(imagesFor([{ type: 'inputImage', imageUrl: 'data:image/jpeg;base64,QUJD' }], {}, thumb).map((i) => i.mime), ['image/jpeg']);
    assert.strictEqual(imagesFor([{ type: 'image', data: 'QUJD', mimeType: 'image/webp' }], {}, thumb)[0].kind, 'data');
  });
  await test('pi/API: resultImages lê content com bloco image (data+mimeType)', () => {
    const imgs = resultImages({ content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] }, {}, thumb);
    assert.strictEqual(imgs.length, 1);
    assert.strictEqual(imgs[0].kind, 'data');
    assert.strictEqual(resultImages({ content: [{ type: 'text', text: 'a' }] }, {}, thumb), undefined);
  });
  await test('sem bloco de imagem, o fallback é o arquivo da entrada (Read/ViewImage/read)', () => {
    const imgs = imagesFor('texto qualquer', { file_path: 'C:\\shots\\tela.png' }, thumb);
    assert.deepStrictEqual(imgs.map((i) => [i.kind, i.path, i.mime]), [['path', 'C:\\shots\\tela.png', 'image/png']]);
    assert.strictEqual(imagesFor('texto', { file_path: 'C:\\src\\main.ts' }, thumb), undefined, 'arquivo de texto não vira imagem');
    assert.strictEqual(imagesFor([{ type: 'text', text: 'x' }], { path: '/repo/foto.jpg' }, thumb)[0].kind, 'path');
    assert.strictEqual(imagesFor(null, { path: 'foto.jpg' }, thumb, __dirname)[0].path, path.join(__dirname, 'foto.jpg'));
  });
  await test('MCP: recurso blob e bloco image com URL', () => {
    const blob = extractImages([{ type: 'resource', resource: { blob: 'QUJD', mimeType: 'image/png' } }]);
    assert.strictEqual(blob[0].kind, 'data');
    const url = extractImages([{ type: 'image', url: 'https://exemplo.com/foto.png' }]);
    assert.deepStrictEqual(url, [{ kind: 'url', url: 'https://exemplo.com/foto.png', mime: null }]);
    assert.strictEqual(extractImages([{ type: 'resource_link', uri: 'https://exemplo.com/foto.png?ref=2' }])[0].kind, 'url');
    assert.deepStrictEqual(extractImages([{ type: 'resource', resource: { uri: 'https://exemplo.com/manual', mimeType: 'text/plain' } }]), []);
  });
  await test('dedupe, teto por resultado e entradas inválidas', () => {
    const many = Array.from({ length: 30 }, () => ({ type: 'image', data: 'QUJD', mimeType: 'image/png' }));
    assert.strictEqual(extractImages(many).length, 1);
    const prefix = 'A'.repeat(64);
    assert.strictEqual(extractImages([
      { type: 'image', data: prefix + 'AAAA', mimeType: 'image/png' },
      { type: 'image', data: prefix + 'BBBB', mimeType: 'image/png' },
    ]).length, 2);
    assert.strictEqual(extractImages(null, { fallbackPath: 'x.txt' }).length, 0);
    assert.strictEqual(isImagePath('a/b/c.PNG'), true);
    assert.strictEqual(isImagePath('a/b/c.txt'), false);
    assert.strictEqual(inputPath({ file_path: ' /a/b.png ' }), '/a/b.png');
    assert.strictEqual(parseDataUrl('data:image/gif;base64,R0lGOD').mime, 'image/gif');
    assert.strictEqual(parseDataUrl('https://x/y.png'), null);
  });
  await test('sem gerador de miniatura a imagem continua listada (modal carrega o original)', () => {
    const imgs = withThumbs(extractImages([{ type: 'image', data: 'QUJD', mimeType: 'image/png' }]), null);
    assert.strictEqual(imgs.length, 1);
    assert.strictEqual(imgs[0].thumb, undefined);
  });

  console.log('Persistência (transcript-data)');
  await test('Codex publica imagens geradas em eventos de ferramenta, inclusive sem caminho salvo', () => {
    const provider = new CodexProvider({ id: 'codex-images', nativeId: 'thread', provider: 'codex', cwd: __dirname }, { makeThumb: thumb });
    const events = [];
    provider.on('event', (event) => events.push(event));
    const notify = (method, item) => provider.onMessage({ method, params: { threadId: 'thread', item } });
    const item = { id: 'generated', type: 'imageGeneration', status: 'in_progress' };
    notify('item/started', item);
    notify('item/completed', { ...item, status: 'completed', result: 'iVBORw0KGgo=' });
    assert.strictEqual(events.find((event) => event.kind === 'tool.start').name, 'ImageGeneration');
    const done = events.find((event) => event.kind === 'tool.end');
    assert.strictEqual(done.toolId, item.id);
    assert.strictEqual(done.images[0].original, 'data:image/png;base64,iVBORw0KGgo=');
    assert.ok(done.images[0].thumb);
    assert.strictEqual(done.isError, false);
    notify('item/completed', { ...item, status: 'failed', failure: { message: 'falhou' } });
    assert.strictEqual(events.at(-1).isError, true);
    assert.strictEqual(events.at(-1).images, undefined);
  });
  await test('reabrir sessão antiga do Codex recupera o PNG salvo pelo exec', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-generated-'));
    const manager = new SessionManager({ userData: root, emit: () => {}, getCommandPath: () => null });
    try {
      const folder = path.join(root, 'generated_images', 'thread');
      const file = path.join(folder, 'exec-generated.png');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, Buffer.from('iVBORw0KGgo=', 'base64'));
      const part = {
        type: 'tool', toolId: 'cell:call', name: 'exec', done: true,
        output: `Script completed\nGenerated images are saved to ${folder} as ${file} by default.`,
      };
      const meta = manager.createImported({ provider: 'codex', nativeId: 'thread', cwd: root }, {
        items: [{ type: 'assistant', id: 'a1', parts: [part] }],
      });
      for (let i = 0; i < 2; i++) {
        const { snapshot } = await manager.load(meta.id);
        assert.deepStrictEqual(snapshot.items[0].parts[0].images, [{ kind: 'path', path: file, mime: 'image/png' }]);
      }
    } finally {
      await manager.disposeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await test('resultado pequeno com imagens fica inline (sem detailId)', () => {
    const imgs = [{ kind: 'path', path: '/a.png', mime: 'image/png', thumb: 'data:image/png;base64,T' }];
    assert.strictEqual(separateResult('curto', null, () => assert.fail('não deveria separar'), imgs), null);
  });
  await test('miniaturas grandes: refs inline no snapshot, thumbs no store de detalhes', () => {
    const imgs = [{ kind: 'path', path: '/a.png', mime: 'image/png', thumb: 'data:image/png;base64,' + 'A'.repeat(70000) }];
    let stored = null;
    const r = separateResult('curto', null, (id, body) => { stored = body; }, imgs);
    assert.ok(r.detailId, 'separado');
    assert.deepStrictEqual(r.images, [{ kind: 'path', path: '/a.png', mime: 'image/png' }], 'snapshot guarda só a referência');
    assert.strictEqual(stored.images, imgs, 'store guarda a imagem completa com a miniatura');
  });
  await test('saída grande separa, mas imagens pequenas ficam inline no snapshot', () => {
    const imgs = [{ kind: 'path', path: '/a.png', mime: 'image/png' }];
    const r = separateResult('x'.repeat(5000), null, () => {}, imgs);
    assert.ok(r.detailId);
    assert.deepStrictEqual(r.images, imgs);
  });
  await test('separateItems: item mantém a referência, thumb vai para detalhes', () => {
    const imgs = [{ kind: 'data', mime: 'image/png', thumb: 'data:image/png;base64,' + 'B'.repeat(70000) }];
    const part = { type: 'tool', toolId: 't1', name: 'Read', done: true, output: 'x', images: imgs };
    let stored = null;
    const changed = separateItems([{ type: 'assistant', id: 'a1', parts: [part] }], (id, body) => { stored = body; });
    assert.strictEqual(changed, true);
    assert.deepStrictEqual(part.images, [{ kind: 'data', mime: 'image/png' }]);
    assert.ok(part.detailId);
    assert.strictEqual(stored.images, imgs);
  });
  await test('sessão reaberta recupera apenas o original solicitado', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-tool-images-'));
    const manager = new SessionManager({ userData: root, emit: () => {}, getCommandPath: () => null });
    try {
      const original = imagesFor([
        { type: 'image', data: 'QUJD', mimeType: 'image/png' },
        { type: 'image', data: 'REVG', mimeType: 'image/png' },
      ], {}, thumb);
      const parts = [{ type: 'tool', toolId: 't1', name: 'Read', done: true, images: original }];
      const meta = manager.createImported({ provider: 'claude', nativeId: 'test-images', cwd: root }, {
        items: [{ type: 'assistant', id: 'a1', parts }],
      });
      const { snapshot } = await manager.load(meta.id);
      const tool = snapshot.items[0].parts[0];
      assert.ok(tool.detailId);
      assert.ok(tool.images.every((image) => image.thumb && !image.original));
      const preview = await manager.toolResult(meta.id, tool.detailId);
      assert.ok(preview.images.every((image) => !image.original));
      const selected = await manager.toolResult(meta.id, tool.detailId, 1);
      assert.strictEqual(selected.images[0].original, undefined);
      assert.strictEqual(selected.images[1].original, original[1].original);
    } finally {
      await manager.disposeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('miniaturas aparecem antes da primeira leitura de cada sequência', async () => {
    const { createServer } = await import('vite');
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    globalThis.window = { api: {} };
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
    try {
      const { ChatImages, ToolImages, generatedImageToolIds } = await server.ssrLoadModule('/src/features/chat/ImageViewer.tsx');
      const read = (toolId) => ({
        type: 'tool', toolId, name: 'Read', images: [{ kind: 'path', path: `/repo/${toolId}.png` }],
      });
      const parts = [
        read('primeira'), read('segunda'),
        { type: 'tool', toolId: 'texto', name: 'Read', done: true, input: { path: '/repo/arquivo.txt' } },
        read('terceira'),
        { type: 'thinking', blockId: 'raciocinio' },
        read('quarta'),
        { type: 'text', blockId: 'mensagem' },
        read('quinta'),
        { type: 'tool', toolId: 'comando', name: 'Shell' },
        read('sexta'),
        { ...read('gerada'), name: 'ImageGeneration' },
        { ...read('recuperada'), name: 'exec' },
        read('setima'),
      ];
      assert.deepStrictEqual(generatedImageToolIds(parts), ['gerada', 'recuperada']);
      const rows = parts.map((part) => {
        const id = part.toolId ?? part.blockId;
        return createElement('div', { key: id, 'data-row': id },
          part.type === 'tool' ? createElement(ToolImages, { toolId: id }) : null);
      });
      const html = renderToStaticMarkup(createElement(ChatImages, {
        sessionId: 'test', cwd: '/repo', items: [{ type: 'assistant', parts }],
      }, createElement('main', null, rows)));
      assert.ok(html.startsWith('<main>'), 'não existe uma galeria fixa antes do histórico');
      const thumbsByRow = [...html.matchAll(/data-row="([^"]+)">(.*?)<\/div>(?=<div data-row|<\/main>)/g)]
        .map(([, row, body]) => [row, [...body.matchAll(/aria-label="Imagem \d+: ([^"]+)"/g)].map((match) => match[1])]);
      assert.deepStrictEqual(thumbsByRow, [
        ['primeira', ['primeira.png', 'segunda.png']],
        ['segunda', []],
        ['texto', []],
        ['terceira', ['terceira.png']],
        ['raciocinio', []],
        ['quarta', ['quarta.png']],
        ['mensagem', []],
        ['quinta', ['quinta.png']],
        ['comando', []],
        ['sexta', ['sexta.png']],
        ['gerada', ['gerada.png', 'recuperada.png']],
        ['recuperada', []],
        ['setima', ['setima.png']],
      ]);
      assert.match(html, /aria-label="Imagens geradas"/);
    } finally {
      delete globalThis.window;
      await server.close();
    }
  });

  console.log(`\n${passed} ok, ${process.exitCode ? 'com falhas' : '0 falhas'}`);
})().catch((e) => { console.error(e); process.exitCode = 1; });

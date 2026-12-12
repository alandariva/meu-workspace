'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MobileServer, lanNetworks, sameLan } = require('../src/main/mobile-server');

test('LAN mode only advertises private IPv4 interfaces and checks the selected subnet', () => {
  const [lan, virtual] = lanNetworks({
    'vEthernet': [{ address: '172.20.112.1', netmask: '255.255.240.0' }],
    'Wi-Fi': [{ address: '192.168.10.20', netmask: '255.255.254.0' }],
    'Other': [{ address: '100.64.0.5', netmask: '255.192.0.0' }, { address: '8.8.8.8', netmask: '255.255.255.0' }],
    'Loopback': [{ address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  });
  assert.equal(lan.name, 'Wi-Fi');
  assert.equal(virtual.name, 'vEthernet');
  assert.equal(sameLan(lan, '192.168.11.30'), true);
  assert.equal(sameLan(lan, '192.168.12.30'), false);
  assert.equal(sameLan(lan, '8.8.8.8'), false);
});

test('LAN serves the mobile app on the selected local interface and rejects other hostnames', async (t) => {
  const [network] = lanNetworks(os.networkInterfaces());
  if (!network) return t.skip('No private IPv4 interface available.');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-mobile-lan-'));
  const server = new MobileServer({ directory, port: 0, dispatch: async () => [] });
  t.after(async () => {
    await server.setEnabled(false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(directory, 'mobile.html'), '<title>Mobile</title>');
  await assert.rejects(server.setEnabled(true, { mode: 'lan', address: '0.0.0.0' }), /rede local/);
  const state = await server.setEnabled(true, { mode: 'lan', address: network.address });
  assert.equal(state.mode, 'lan');
  assert.equal(state.url, `http://${network.address}:${state.port}/`);
  assert.equal((await fetch(state.url)).status, 200);
  assert.equal((await fetch(new URL('/api/sessions', state.url), { headers: { Authorization: `Bearer ${state.code}` } })).status, 200);
  const status = await new Promise((resolve, reject) => {
    http.get(state.url, { headers: { Host: 'another.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('mobile transport authenticates every action and revokes access when disabled', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-mobile-'));
  const calls = [];
  const server = new MobileServer({
    directory, port: 0,
    dispatch: async (...args) => { calls.push(args); return { action: args[0] }; },
  });
  t.after(async () => {
    await server.setEnabled(false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(directory, 'mobile.html'), '<title>Mobile</title>');
  await fs.writeFile(path.join(directory, 'index.html'), '<title>Desktop</title>');
  assert.equal(server.status().enabled, false);
  const [state, duplicate] = await Promise.all([server.setEnabled(true), server.setEnabled(true)]);
  assert.equal(duplicate.code, state.code);
  assert.equal(server.server.address().address, '127.0.0.1');
  const base = `http://127.0.0.1:${state.port}`;
  const headers = { Authorization: `Bearer ${state.code}` };

  const page = await fetch(base);
  assert.equal(await page.text(), '<title>Mobile</title>');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/index.html`)).status, 404);
  assert.equal((await fetch(`${base}/api/sessions?code=${state.code}`)).status, 401);
  assert.equal((await fetch(`${base}/api/sessions/session-1`, { method: 'POST' })).status, 401);
  assert.deepEqual(calls, []);

  const post = (body) => fetch(`${base}/api/sessions/session-1`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(`${base}/api/sessions`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions/session-1?limit=40&revision=old`, { headers })).status, 200);
  assert.equal((await post({ action: 'send', text: 'Olá' })).status, 200);
  assert.equal((await post({ action: 'permission', requestId: '42', choice: { name: 'deny' } })).status, 200);
  assert.equal((await post({ action: 'interrupt' })).status, 200);
  assert.equal((await post({ action: 'resumeQueue' })).status, 200);
  assert.equal((await post({ action: 'send', text: ' ' })).status, 400);
  assert.equal((await post({ action: 'run', command: 'anything' })).status, 400);
  assert.equal((await fetch(`${base}/api/results/session-1/result-1`, { headers })).status, 200);
  assert.deepEqual(calls, [
    ['list'],
    ['read', 'session-1', { limit: 40, revision: 'old' }],
    ['send', 'session-1', { text: 'Olá' }],
    ['permission', 'session-1', { requestId: '42', choice: { name: 'deny' } }],
    ['interrupt', 'session-1'],
    ['resumeQueue', 'session-1'],
    ['result', 'session-1', { ref: 'result-1' }],
  ]);

  assert.equal((await server.setEnabled(false)).code, null);
  const again = await server.setEnabled(true);
  assert.notEqual(again.code, state.code);
  assert.equal((await fetch(`http://127.0.0.1:${again.port}/api/sessions`, { headers })).status, 401);
});

test('mobile serves session image bytes with pairing and confines Markdown images to the session folder', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-mobile-images-'));
  const root = path.join(directory, 'workspace');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZUAAAAASUVORK5CYII=', 'base64');
  const calls = [];
  const server = new MobileServer({
    directory, port: 0,
    dispatch: async (action, id, payload) => {
      calls.push([action, id, payload]);
      if (payload.kind === 'tool') return { dataUrl: `data:image/png;base64,${png.toString('base64')}` };
      if (payload.kind === 'attachment') return { path: path.join(directory, 'attachment.png') };
      return { path: payload.source, root };
    },
  });
  t.after(async () => {
    await server.setEnabled(false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.mkdir(root);
  await fs.writeFile(path.join(directory, 'mobile.html'), '<title>Mobile</title>');
  await fs.writeFile(path.join(directory, 'attachment.png'), png);
  await fs.writeFile(path.join(root, 'inside.png'), png);
  const state = await server.setEnabled(true);
  const base = new URL('api/images/session-1', state.url);
  const fetchImage = (params, authorized = true) => {
    const url = new URL(base);
    url.search = new URLSearchParams(params).toString();
    return fetch(url, { headers: authorized ? { Authorization: `Bearer ${state.code}` } : {} });
  };
  const tool = { kind: 'tool', ref: 'provider:item.1', index: '0' };
  assert.equal((await fetchImage(tool, false)).status, 401);
  assert.equal((await fetchImage({ ...tool, index: '-1' })).status, 400);
  assert.deepEqual(calls, []);
  for (const params of [
    tool, { kind: 'attachment', ref: 'message-1', index: '1' },
    { kind: 'markdown', ref: 'message-2', source: 'inside.png' },
  ]) {
    const response = await fetchImage(params);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.match(response.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  assert.equal((await fetchImage({ kind: 'markdown', ref: 'message-2', source: '../attachment.png' })).status, 404);
  assert.deepEqual(calls[0], ['image', 'session-1', { kind: 'tool', ref: 'provider:item.1', index: 0 }]);
});

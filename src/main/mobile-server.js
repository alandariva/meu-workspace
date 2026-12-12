'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const { networkInterfaces } = require('node:os');
const { isIPv4 } = require('node:net');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { validId } = require('./transcript-data');
const { parseDataUrl } = require('./tool-images');
const { readImage } = require('./fs-service');
const { contains } = require('./projects');

const PORT = 4687;
const HOST = '127.0.0.1';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.wasm': 'application/wasm' };
const POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function privateIPv4(address) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function lanNetworks(interfaces) {
  return Object.entries(interfaces).flatMap(([name, addresses]) => (addresses || [])
    .filter(({ address, netmask, internal }) => !internal && privateIPv4(address) && isIPv4(netmask) && netmask !== '0.0.0.0')
    .map(({ address, netmask }) => ({ name, address, netmask })))
    .sort((a, b) => Number(/virtual|vethernet|wsl|docker|vmware|vpn|vbox|hyper-v/i.test(a.name))
      - Number(/virtual|vethernet|wsl|docker|vmware|vpn|vbox|hyper-v/i.test(b.name)));
}

const ipv4Number = (address) => address.split('.').reduce((ip, octet) => (ip << 8) | Number(octet), 0);

function sameLan(network, peer) {
  if (!privateIPv4(peer)) return false;
  const mask = ipv4Number(network.netmask);
  return (ipv4Number(peer) & mask) === (ipv4Number(network.address) & mask);
}

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function sendImage(res, image) {
  if (!image) throw new RequestError(404, 'Imagem indisponível.');
  const inline = parseDataUrl(image.dataUrl);
  let imagePath = image.path;
  if (imagePath && image.root) {
    const root = await fs.realpath(image.root);
    try {
      const source = imagePath.startsWith('file:') ? fileURLToPath(imagePath) : decodeURIComponent(imagePath);
      const resolved = path.resolve(root, source);
      if (!contains(root, resolved)) throw new Error('outside workspace');
      imagePath = await fs.realpath(resolved);
      if (!contains(root, imagePath)) throw new Error('outside workspace');
    } catch { throw new RequestError(404, 'Imagem indisponível.'); }
  }
  const file = imagePath ? await readImage(imagePath) : null;
  if (file?.tooLarge) throw new RequestError(413, 'Arquivo grande demais para abrir aqui.');
  const mime = inline?.mime ?? file?.mime;
  const data = inline ? Buffer.from(inline.data, 'base64') : file?.data;
  if (!data?.length || !mime?.startsWith('image/')) throw new RequestError(404, 'Imagem indisponível.');
  res.writeHead(200, { 'Content-Type': mime, 'Content-Security-Policy': "default-src 'none'; sandbox" });
  res.end(data);
}

async function jsonBody(req) {
  if (req.headers['content-type'] !== 'application/json') throw new RequestError(415, 'Formato inválido.');
  if (Number(req.headers['content-length']) > 128_000) throw new RequestError(413, 'Mensagem muito longa.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 128_000) throw new RequestError(413, 'Mensagem muito longa.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400, 'Pedido inválido.'); }
}

class MobileServer {
  constructor({ directory, dispatch, port = PORT, interfaces = networkInterfaces }) {
    this.directory = directory;
    this.dispatch = dispatch;
    this.port = port;
    this.interfaces = interfaces;
    this.server = null;
    this.code = null;
    this.mode = null;
    this.lifecycle = Promise.resolve();
  }

  status() {
    const address = this.server?.address();
    return {
      enabled: !!address && !!this.code, port: address?.port ?? this.port, code: this.code,
      mode: this.mode, url: address ? `http://${address.address}:${address.port}/` : null,
      networks: lanNetworks(this.interfaces()).map(({ name, address }) => ({ name, address })),
    };
  }

  setEnabled(enabled, options) {
    const work = this.lifecycle.then(() => enabled ? this.start(options) : this.stop());
    this.lifecycle = work.catch(() => {});
    return work;
  }

  async start({ mode = 'proxy', address } = {}) {
    if (this.server) return this.status();
    const network = mode === 'lan' ? lanNetworks(this.interfaces()).find((entry) => entry.address === address) : null;
    if (mode === 'lan' && !network) throw new Error('Selecione um endereço da rede local disponível.');
    if (mode !== 'lan' && mode !== 'proxy') throw new Error('Modo de acesso inválido.');
    try { await fs.access(path.join(this.directory, 'mobile.html')); }
    catch { throw new Error('A interface móvel precisa ser compilada com npm run build.'); }
    const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
      void this.handle(req, res, network);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, network?.address ?? HOST, resolve);
    });
    this.code = randomBytes(24).toString('base64url');
    this.mode = mode;
    this.server = server;
    return this.status();
  }

  async stop() {
    const server = this.server;
    this.code = null;
    this.mode = null;
    this.server = null;
    if (server) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    return this.status();
  }

  authorized(header) {
    const code = this.code;
    if (!code || typeof header !== 'string' || header.length !== code.length + 7 || !header.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(header.slice(7));
    return supplied.length === code.length && timingSafeEqual(supplied, Buffer.from(code));
  }

  async handle(req, res, network) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', POLICY);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      if (network && (req.headers.host !== `${network.address}:${req.socket.localPort}` || !sameLan(network, req.socket.remoteAddress))) {
        throw new RequestError(403, 'Abra o endereço mostrado no Meu Workspace a partir da mesma rede local.');
      }
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        if (!this.authorized(req.headers.authorization)) throw new RequestError(401, 'Código de pareamento inválido.');
        const [, , route, id, ref, ...extra] = url.pathname.split('/');
        if (extra.length || (id !== undefined && !validId(id)) || (ref !== undefined && !validId(ref))) throw new RequestError(404, 'Pedido desconhecido.');
        if (req.method === 'GET' && route === 'sessions' && id === undefined) return json(200, await this.dispatch('list'));
        if (req.method === 'GET' && route === 'sessions' && id && ref === undefined) {
          const limit = Number(url.searchParams.get('limit')) || 40;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new RequestError(400, 'Limite inválido.');
          return json(200, await this.dispatch('read', id, { limit, revision: url.searchParams.get('revision') }));
        }
        if (req.method === 'GET' && route === 'results' && id && ref) return json(200, await this.dispatch('result', id, { ref }));
        if (req.method === 'GET' && route === 'images' && id && ref === undefined) {
          const kind = url.searchParams.get('kind');
          const owner = url.searchParams.get('ref');
          if (!owner || owner.length > 512) throw new RequestError(400, 'Referência de imagem inválida.');
          if (kind === 'markdown') {
            const source = url.searchParams.get('source');
            if (!source || source.length > 1500) throw new RequestError(400, 'Referência de imagem inválida.');
            return await sendImage(res, await this.dispatch('image', id, { ref: owner, kind, source }));
          }
          const rawIndex = url.searchParams.get('index');
          const index = Number(rawIndex);
          if (!['tool', 'attachment'].includes(kind) || !/^\d{1,2}$/.test(rawIndex || '') || index > 19) {
            throw new RequestError(400, 'Referência de imagem inválida.');
          }
          return await sendImage(res, await this.dispatch('image', id, { ref: owner, index, kind }));
        }
        if (req.method === 'POST' && route === 'sessions' && id && ref === undefined) {
          const body = await jsonBody(req);
          if (body?.action === 'send' && typeof body.text === 'string' && body.text.trim() && body.text.length <= 20000) {
            return json(200, await this.dispatch('send', id, { text: body.text }));
          }
          if (body?.action === 'interrupt') return json(200, await this.dispatch('interrupt', id));
          if (body?.action === 'resumeQueue') return json(200, await this.dispatch('resumeQueue', id));
          if (body?.action === 'permission' && typeof body.requestId === 'string' && typeof body.choice?.name === 'string') {
            return json(200, await this.dispatch('permission', id, { requestId: body.requestId, choice: body.choice }));
          }
          throw new RequestError(400, 'Ação inválida.');
        }
        throw new RequestError(404, 'Pedido desconhecido.');
      }
      const entry = url.pathname === '/' || url.pathname === '/mobile.html';
      const file = entry ? 'mobile.html' : url.pathname.slice(1);
      const type = TYPES[path.extname(file)];
      if (req.method !== 'GET' || !type || (!entry && !/^assets\/[\w.-]+$/.test(file))) throw new RequestError(404, 'Página não encontrada.');
      const data = await fs.readFile(path.join(this.directory, file));
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
    } catch (error) {
      const status = error.status || (error.code === 'ENOENT' ? 404 : 500);
      if (status === 500) console.error('Acesso móvel:', error.message);
      if (!res.destroyed) json(status, { error: error.status ? error.message : 'Não foi possível atender ao pedido.' });
    }
  }
}

module.exports = { MobileServer, RequestError, lanNetworks, sameLan };

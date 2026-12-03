import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkCaller, InboxError, loadOrCreateToken, parseInboxBody, samePage, sameToken, startLocalInbox, type InboxFile, type InboxSticker,
} from '../src/local-inbox.js';
import { normalizeStickerAudio, stillToAnimated } from '../src/convert.js';
import { inspectWebp } from '../src/webp.js';
import { ffmpeg, withTempDir } from '../src/ffmpeg.js';

/** WebP mínimo (só o cabeçalho RIFF/WEBP; o bot confere o resto depois). */
const FAKE_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);

function freePort(): Promise<number> {
  return new Promise(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });
}

test('entrada local: senha criada uma vez e guardada', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'entrada-'));
  try {
    const first = loadOrCreateToken(dir);
    assert.match(first, /^[A-Za-z0-9_-]{24,}$/);
    assert.equal(loadOrCreateToken(dir), first, 'a mesma senha ao abrir de novo');
    assert.equal((await readFile(join(dir, 'entrada-local.token'), 'utf8')).trim(), first);
    assert.ok(sameToken(first, first));
    assert.ok(!sameToken('errada', first));
    assert.ok(!sameToken(undefined, first));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('entrada local: só extensões e programas deste computador, pelo nome localhost', () => {
  assert.equal(checkCaller({ host: '127.0.0.1:3998' }, 3998), undefined, 'programa local, sem Origin');
  assert.equal(checkCaller({ host: 'localhost:3998', origin: 'chrome-extension://abcdef' }, 3998), undefined);
  assert.equal(checkCaller({ host: '127.0.0.1:3998', origin: 'moz-extension://abcdef' }, 3998), undefined);
  assert.equal(checkCaller({ host: '127.0.0.1:3998', origin: 'https://site-qualquer.com' }, 3998), 'origem', 'página da internet');
  assert.equal(checkCaller({ host: 'localhost:3998', origin: 'http://localhost:3998' }, 3998), undefined, 'a própria página');
  assert.equal(checkCaller({ host: 'localhost:3998', origin: 'http://localhost:4000' }, 3998), 'origem', 'outra porta local');
  assert.ok(samePage({ origin: 'http://127.0.0.1:3998' }, 3998));
  assert.ok(samePage({ 'sec-fetch-site': 'same-origin' }, 3998), 'GET da própria página (sem Origin)');
  assert.ok(!samePage({ origin: 'chrome-extension://abc' }, 3998), 'extensão precisa da senha');
  assert.ok(!samePage({ 'sec-fetch-site': 'cross-site', referer: 'https://site.com/' }, 3998));
  assert.ok(!samePage({}, 3998), 'programa sem cabeçalhos precisa da senha');
  assert.equal(checkCaller({ host: 'evil.com:3998' }, 3998), 'host', 'DNS rebinding');
  assert.equal(checkCaller({ host: '127.0.0.1:4000' }, 3998), 'host');
});

test('entrada local: confere o JSON (WebP em base64, som opcional, nomes curtos)', () => {
  const body = parseInboxBody({ webp: FAKE_WEBP.toString('base64'), audio: Buffer.from('som').toString('base64'), pacote: ' Fofoca\u0007 ', autor: 'x'.repeat(100) });
  assert.deepEqual(body.webp, FAKE_WEBP);
  assert.equal(body.audio?.toString(), 'som');
  assert.equal(body.pack, 'Fofoca');
  assert.equal(body.publisher?.length, 60);
  assert.equal(parseInboxBody({ webp: `data:image/webp;base64,${FAKE_WEBP.toString('base64')}` }).audio, undefined, 'aceita data: URL');
  assert.throws(() => parseInboxBody({}), InboxError);
  assert.throws(() => parseInboxBody({ webp: Buffer.from('não é webp').toString('base64') }), /WebP/);
  assert.throws(() => parseInboxBody({ webp: '***' }), /base64/);
  assert.throws(() => parseInboxBody('texto'), InboxError);
});

test('entrada local: servidor recusa sem senha e entrega a figurinha com a senha certa', async () => {
  const port = await freePort();
  const got: InboxSticker[] = [];
  const files: InboxFile[] = [];
  let up = true;
  const server = startLocalInbox({
    port, token: 'senha-de-teste-123456789012', online: () => up, maxFileBytes: 1024,
    handle: async sticker => { got.push(sticker); return { withSound: !!sticker.audio, to: '•••••1234' }; },
    handleFile: async file => { files.push(file); return { withSound: false, to: '•••••1234', notice: 'teste' }; },
  });
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${port}`;
  const post = (token: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${url}/figurinha`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  try {
    const payload = { webp: FAKE_WEBP.toString('base64'), audio: Buffer.from('som').toString('base64') };
    assert.equal((await post('errada', payload)).status, 401);
    assert.equal((await post('senha-de-teste-123456789012', payload, { origin: 'https://site.com' })).status, 403);
    const ok = await post('senha-de-teste-123456789012', payload, { origin: 'chrome-extension://abc' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'chrome-extension://abc');
    assert.deepEqual(await ok.json(), { ok: true, comSom: true, para: '•••••1234' });
    assert.equal(got.length, 1);
    const status = await fetch(`${url}/estado`, { headers: { authorization: 'Bearer senha-de-teste-123456789012' } });
    assert.deepEqual(await status.json(), { ok: true, online: true });
    // A página: abre sem senha, não pode ir dentro de outro site, e manda arquivos sem senha (mesma origem).
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Mandar figurinhas/);
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    const self = `http://127.0.0.1:${port}`;
    const file = await fetch(`${url}/arquivo?ajuste=inteiro`, {
      method: 'POST', headers: { origin: self, 'content-type': 'image/png', 'x-nome': encodeURIComponent('foto ção.png') }, body: Buffer.from('png'),
    });
    assert.deepEqual(await file.json(), { ok: true, comSom: false, para: '•••••1234', aviso: 'teste' });
    assert.deepEqual(files.map(f => [f.name, f.type, f.fit, f.data.toString()]), [['foto ção.png', 'image/png', 'inteiro', 'png']]);
    const fromSite = await fetch(`${url}/arquivo`, { method: 'POST', headers: { origin: 'https://site.com' }, body: 'x' });
    assert.equal(fromSite.status, 403, 'outro site não manda arquivo');
    const noToken = await fetch(`${url}/arquivo`, { method: 'POST', headers: { origin: 'chrome-extension://abc' }, body: 'x' });
    assert.equal(noToken.status, 401, 'extensão sem senha');
    const big = await fetch(`${url}/arquivo`, { method: 'POST', headers: { origin: self }, body: Buffer.alloc(2048) });
    assert.equal(big.status, 413, 'arquivo maior que o limite');
    assert.equal(files.length, 1);
    up = false;
    const offline = await post('senha-de-teste-123456789012', payload);
    assert.equal(offline.status, 503, 'bot desconectado');
    assert.equal(got.length, 1);
  } finally { server.close(); }
});

test('entrada local: figurinha parada com som vira animada com a duração do som', async () => {
  const still = await withTempDir(async dir => {
    const file = join(dir, 'parada.webp');
    await ffmpeg(['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=512x512:duration=1', '-frames:v', '1', '-c:v', 'libwebp', file]);
    return readFile(file);
  });
  assert.equal(inspectWebp(still).animated, false);
  const animated = inspectWebp(await stillToAnimated(still, 4200));
  assert.equal(animated.animated, true);
  assert.ok(animated.frames >= 2, `quadros: ${animated.frames}`);
  assert.equal(animated.width, 512);
  assert.ok(Math.abs(animated.durationMs - 4200) <= 600, `duração ${animated.durationMs}`);
});

test('entrada local: som de fora vira Ogg/Opus mono 48 kHz, cortado em 30 s', async () => {
  const input = await withTempDir(async dir => {
    const file = join(dir, 'som.mp3');
    await ffmpeg(['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', file]);
    return readFile(file);
  });
  const { audio, durationMs } = await normalizeStickerAudio(input);
  assert.equal(audio.subarray(0, 4).toString('latin1'), 'OggS');
  assert.ok(audio.includes(Buffer.from('OpusHead')));
  assert.ok(Math.abs(durationMs - 2000) < 100, `duração ${durationMs}`);
  await assert.rejects(normalizeStickerAudio(Buffer.from('não é áudio')));
});

test('painel simplificado: status e envio individual, sem rotas administrativas antigas', async () => {
  const port = await freePort();
  const seen: InboxFile[] = [];
  let now = 1000;
  const server = startLocalInbox({
    port, token: 'senha-de-teste-123456789012', online: () => true, maxFileBytes: 1024, clock: () => now,
    panelPage: '<h1>Crie sua figurinha</h1>',
    panel: async () => ({ online: true }),
    handle: async () => ({ withSound: false, to: '1234' }),
    handleFile: async file => { seen.push(file); return { withSound: !file.withoutSound, to: '1234' }; },
  });
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${port}`;
  const headers = { origin: url, 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(url + '/painel/status', { headers })).status, 200);
    for (const path of ['/painel/mensagem', '/painel/grupos', '/painel/grupo', '/painel/pausa']) {
      assert.equal((await fetch(url + path, { headers })).status, 404);
      assert.equal((await fetch(url + path, { method: 'POST', headers, body: '{}' })).status, 404);
    }
    const upload = (destino: string, creator = 'João', extra = '') => fetch(url + '/arquivo?som=off&destino=' + encodeURIComponent(destino) + extra, {
      method: 'POST', headers: { origin: url, 'content-type': 'video/mp4', 'x-criador': encodeURIComponent(creator), 'x-autorizado': '1' }, body: Buffer.from('teste'),
    });
    assert.equal((await upload('12345@g.us')).status, 400);
    assert.equal((await upload('self')).status, 400);
    assert.equal((await upload('')).status, 400);
    assert.equal((await upload('5519999999999', '  ')).status, 400);
    assert.equal((await upload('5519999999999', 'João', '&corte=custom&inicio=10&fim=5')).status, 400);
    assert.equal((await upload('5519999999999', 'João', '&corte=custom&inicio=0&fim=11')).status, 400);
    assert.equal(seen.length, 0);
    const first = await upload('5519999999999');
    assert.equal(first.status, 200);
    assert.equal((await first.json()).cooldown, 120);
    const limited = await upload('5519999999999');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '120');
    assert.equal((await upload('551999999999')).status, 429);
    now += 119_000;
    assert.equal((await upload('5519999999999')).headers.get('retry-after'), '1');
    now += 1000;
    assert.equal(seen[0]?.target, '5519999999999');
    assert.equal(seen[0]?.creator, 'João');
    assert.equal(seen[0]?.withoutSound, true);
    assert.equal(seen[0]?.startSeconds, 0);
    assert.equal(seen[0]?.maxSeconds, 10);
    assert.equal((await upload('5519999999999', 'João', '&corte=custom&inicio=12&fim=18.5')).status, 200);
    assert.equal(seen[1]?.startSeconds, 12);
    assert.equal(seen[1]?.maxSeconds, 6.5);
    assert.equal(seen[1]?.customClip, true);
    assert.equal((await upload('5519888888888')).status, 200, 'outro número pode gerar independentemente');
    const noConsent = await fetch(url + '/arquivo?destino=5519777777777', { method: 'POST', headers: { origin: url, 'x-criador': 'Joao' }, body: 'teste' });
    assert.equal(noConsent.status, 400);
    assert.equal(seen.length, 3);
  } finally { server.close(); }
});

// A prévia publicitária é apenas visual e não deve carregar scripts externos.
test('painel: seis reservas publicitárias locais e nenhum script AdSense ativo', async () => {
  const { PANEL_PAGE } = await import('../src/panel-page.js');
  assert.equal((PANEL_PAGE.match(/data-ad-position=/g) ?? []).length, 6);
  assert.match(PANEL_PAGE, /get\('anuncios'\)==='1'/);
  assert.doesNotMatch(PANEL_PAGE, /pagead2\.googlesyndication\.com|adsbygoogle|ca-pub-/i);
  assert.match(PANEL_PAGE, /id="consent" required/);
});

test('cooldown: uma solicitação simultânea por número e expiração após dois minutos', async () => {
  const { WebCooldown } = await import('../src/local-inbox.js');
  let now = 1000;
  const gate = new WebCooldown(() => now);
  const end = gate.begin('5519999999999');
  assert.throws(() => gate.begin('551999999999'), /processamento/);
  end(); // erro de conversão, sem complete: pode tentar novamente
  const next = gate.begin('5519999999999');
  now += 50_000;
  gate.complete('5519999999999'); next();
  now += 119_999;
  assert.throws(() => gate.begin('5519999999999'), /dois minutos/);
  now++;
  gate.begin('5519999999999')();
});

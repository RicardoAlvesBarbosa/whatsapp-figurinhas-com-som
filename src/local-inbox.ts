/**
 * Entrada local: mandar figurinhas a partir DESTE computador. Desligada por padrão (LOCAL_INBOX=true liga).
 *
 * - Página http://localhost:<porta>: arraste fotos, GIFs, vídeos ou figurinhas e o bot manda no WhatsApp do dono.
 * - Programas e extensões do navegador (com a senha de dados/entrada-local.token) mandam figurinha pronta.
 *
 * Segurança: só escuta em 127.0.0.1; Host precisa ser localhost/127.0.0.1 na porta certa (contra DNS rebinding);
 * páginas da internet (Origin http/https de outro endereço) são recusadas. Sem senha, só a própria página
 * (mesma origem) é atendida; extensões e programas precisam da senha.
 *
 * GET  /            · a página
 * GET  /estado      → { ok, online }
 * POST /figurinha   · JSON { webp: base64, audio?: base64, pacote?, autor? }  (figurinha pronta)
 * POST /arquivo     · corpo = o arquivo (foto, GIF, vídeo, webp), cabeçalho x-nome; ?ajuste=inteiro|cortar
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { INBOX_PAGE } from './inbox-page.js';
import { MAX_SECONDS, MAX_SOUND_SECONDS } from './convert.js';

export type InboxSticker = { webp: Buffer; audio?: Buffer; pack?: string; publisher?: string };
export type InboxFile = { data: Buffer; name: string; type: string; fit: 'cortar' | 'inteiro'; target?: string; withoutSound?: boolean; creator?: string; startSeconds?: number; maxSeconds?: number; customClip?: boolean };
export type InboxResult = { withSound: boolean; to: string; notice?: string };
export type InboxHandler = (sticker: InboxSticker) => Promise<InboxResult>;
export type InboxFileHandler = (file: InboxFile) => Promise<InboxResult>;

/** Erro com mensagem para mostrar a quem chamou (vira { ok: false, erro }). */
export class InboxError extends Error {
  constructor(message: string, readonly status = 400, readonly retryAfter?: number) { super(message); }
}

/** Maior JSON aceito em /figurinha: até 1 MB de figurinha + o som, em base64 (+33%). */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const WEB_COOLDOWN_SECONDS = 120;
const MAX_WEB_IN_FLIGHT = 5;

/** Normaliza variantes brasileiras com/sem o nono dígito, conservando o DDI. */
function cooldownNumber(phone: string): string {
  if (/^55\d{2}9\d{8}$/.test(phone)) return phone.slice(0, 4) + phone.slice(5);
  return phone;
}

/** Limite por destinatário, sem guardar o número em texto aberto. Expira em memória. */
export class WebCooldown {
  private readonly pending = new Set<string>();
  private readonly until = new Map<string, number>();
  private readonly secret = randomBytes(32);
  constructor(private readonly clock = Date.now) {}
  private key(phone: string): string { return createHmac('sha256', this.secret).update(cooldownNumber(phone)).digest('hex'); }
  begin(phone: string): () => void {
    const key = this.key(phone), now = this.clock();
    for (const [id, expires] of this.until) if (expires <= now) this.until.delete(id);
    if (this.pending.has(key)) throw new InboxError('Já existe uma figurinha em processamento para este número.', 429, 5);
    const remaining = Math.ceil(((this.until.get(key) ?? 0) - now) / 1000);
    if (remaining > 0) throw new InboxError('Aguarde dois minutos entre figurinhas.', 429, remaining);
    if (this.pending.size >= MAX_WEB_IN_FLIGHT) throw new InboxError('Fila cheia. Tente novamente em instantes.', 429, 5);
    this.pending.add(key);
    return () => { this.pending.delete(key); };
  }
  complete(phone: string): void { this.until.set(this.key(phone), this.clock() + WEB_COOLDOWN_SECONDS * 1000); }
}

/** Senha da entrada local: criada na primeira vez e guardada em dados/entrada-local.token. */
export function loadOrCreateToken(dir: string): string {
  const file = join(dir, 'entrada-local.token');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{24,}$/.test(saved)) return saved;
  } catch { /* primeira vez */ }
  const token = randomBytes(18).toString('base64url');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
function decodeBase64(value: unknown, field: string): Buffer | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new InboxError(`"${field}" precisa ser texto em base64.`);
  const clean = value.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!BASE64.test(clean)) throw new InboxError(`"${field}" não é base64 válido.`);
  return Buffer.from(clean, 'base64');
}

const cleanName = (value: unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || undefined : undefined;

export const isWebp = (data: Buffer) => data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP';

/** Lê e confere o JSON de POST /figurinha. */
export function parseInboxBody(json: unknown): InboxSticker {
  if (!json || typeof json !== 'object') throw new InboxError('Mande um JSON com "webp" (base64).');
  const body = json as Record<string, unknown>;
  const webp = decodeBase64(body.webp, 'webp');
  if (!webp?.length) throw new InboxError('Faltou a figurinha ("webp" em base64).');
  if (!isWebp(webp)) throw new InboxError('A figurinha precisa ser um arquivo WebP.');
  const audio = decodeBase64(body.audio, 'audio');
  return { webp, audio: audio?.length ? audio : undefined, pack: cleanName(body.pacote), publisher: cleanName(body.autor) };
}

const selfOrigins = (port: number) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

/**
 * Quem pode chamar: só pelo nome localhost/127.0.0.1 na porta certa, e só a própria página, extensões
 * do navegador ou programas locais (sem Origin). Devolve o motivo da recusa, ou undefined.
 */
export function checkCaller(headers: IncomingMessage['headers'], port: number): string | undefined {
  const host = (headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'host';
  const origin = headers.origin;
  if (origin && !/^(chrome|moz)-extension:\/\//.test(origin) && !selfOrigins(port).includes(origin)) return 'origem';
  return undefined;
}

/** A própria página (mesma origem) não precisa de senha; extensões e programas precisam. */
export function samePage(headers: IncomingMessage['headers'], port: number): boolean {
  const origin = headers.origin;
  if (origin) return selfOrigins(port).includes(origin);
  // Sem Origin (GET da própria página em alguns navegadores): só se veio dela (Referer) ou é navegação.
  const referer = headers.referer ?? '';
  return selfOrigins(port).some(o => referer === o || referer.startsWith(`${o}/`)) || headers['sec-fetch-site'] === 'same-origin';
}

export function sameToken(given: string | undefined, token: string): boolean {
  const a = Buffer.from(given ?? ''), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(headers: IncomingMessage['headers']): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1];
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk); // passou do limite: o resto é descartado e a resposta diz o motivo
    });
    req.on('end', () => {
      if (size > max) reject(new InboxError(`Arquivo grande demais (máximo ${Math.max(1, Math.round(max / 1024 / 1024))} MB).`, 413));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export type LocalInboxOptions = {
  port: number;
  token: string;
  online: () => boolean;
  handle: InboxHandler;
  handleFile: InboxFileHandler;
  /** Maior arquivo aceito em /arquivo. */
  maxFileBytes: number;
  onError?: (error: unknown) => void;
  panelPage?: string;
  panel?: (path: string, body: unknown) => Promise<object>;
  /** Relógio injetável para testes de limite, sem espera real. */
  clock?: () => number;
};

/** Liga a entrada local. Um pedido por vez (as figurinhas saem na ordem em que chegaram). */
export function startLocalInbox(options: LocalInboxOptions): Server {
  let chain: Promise<unknown> = Promise.resolve();
  let queued = 0;
  const cooldown = new WebCooldown(options.clock);
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    if (queued >= 5) throw new InboxError('Fila local cheia. Tente novamente.', 429);
    queued++;
    const job = chain.then(work).finally(() => { queued--; });
    chain = job.catch(() => {});
    return job;
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> = origin && !selfOrigins(options.port).includes(origin) ? {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'authorization, content-type, x-nome',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-private-network': 'true',
      vary: 'origin',
    } : {};
    const reply = (status: number, body: object, retryAfter?: number) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }), ...cors });
      res.end(JSON.stringify(body));
    };
    if (checkCaller(req.headers, options.port)) { reply(403, { ok: false, erro: 'Só este computador pode usar a entrada local.' }); return; }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        // A página não roda nada de fora e não pode ser posta dentro de outro site.
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
      });
      res.end(options.panelPage ?? INBOX_PAGE);
      return;
    }
    if (!samePage(req.headers, options.port) && !sameToken(bearer(req.headers), options.token)) {
      reply(401, { ok: false, erro: 'Senha da entrada local errada. Veja com "entrada" na janela do bot.' });
      return;
    }
    if (req.method === 'GET' && path === '/estado') { reply(200, { ok: true, online: options.online() }); return; }
    let release: (() => void) | undefined;
    try {
      if (options.panel && path.startsWith('/painel/')) {
        if (!samePage(req.headers, options.port)) throw new InboxError('Acesso apenas pelo painel local.', 403);
        if (path !== '/painel/status') throw new InboxError('Rota inexistente.', 404);
        if (req.method !== 'GET') throw new InboxError('Método inválido.', 405);
        reply(200, { ok: true, ...await options.panel(path, null) }); return;
      }
      if (req.method !== 'POST' || (path !== '/figurinha' && path !== '/arquivo')) throw new InboxError('Use POST /figurinha ou POST /arquivo.', 404);
      if (!options.online()) throw new InboxError('O bot ainda não está conectado ao WhatsApp. Tente de novo em instantes.', 503);
      let result: InboxResult;
      if (path === '/figurinha') {
        if (options.panel) throw new InboxError('Use o formulário de geração de figurinhas.', 404);
        const raw = await readBody(req, MAX_BODY_BYTES);
        let json: unknown;
        try { json = JSON.parse(raw.toString('utf8')); } catch { throw new InboxError('O corpo precisa ser JSON.'); }
        const sticker = parseInboxBody(json);
        result = await inOrder(() => options.handle(sticker));
      } else {
        let name = 'arquivo';
        try { name = decodeURIComponent(String(req.headers['x-nome'] ?? 'arquivo')).replace(/[\u0000-\u001f]/g, '').slice(0, 120) || name; } catch { /* nome estranho */ }
        const fit = new URL(req.url ?? '/', 'http://x').searchParams.get('ajuste') === 'inteiro' ? 'inteiro' : 'cortar';
        const params = new URL(req.url ?? '/', 'http://x').searchParams;
        const target = options.panel ? params.get('destino') ?? undefined : undefined;
        const withoutSound = !!options.panel && params.get('som') === 'off';
        let creator: string | undefined, startSeconds: number | undefined, maxSeconds: number | undefined, customClip = false;
        if (options.panel) {
          if (!samePage(req.headers, options.port) || !selfOrigins(options.port).includes(req.headers.origin ?? '')) throw new InboxError('Origem inválida.', 403);
          if (!target || !/^\d{8,15}$/.test(target)) throw new InboxError('Informe um número de WhatsApp com DDI e DDD.');
          if (req.headers['x-autorizado'] !== '1') throw new InboxError('Confirme a autorização do destinatário.');
          try { creator = decodeURIComponent(String(req.headers['x-criador'] ?? '')).replace(/[\u0000-\u001f\u007f]/g, '').trim(); } catch { throw new InboxError('Nome inválido.'); }
          if (!creator || creator.length > 50) throw new InboxError('Informe seu nome (até 50 caracteres).');
          const cut = params.get('corte') ?? 'first';
          if (cut === 'first') { startSeconds = 0; maxSeconds = MAX_SECONDS; }
          else if (cut === 'custom') {
            const from = params.get('inicio'), to = params.get('fim');
            if (!from?.trim() || !to?.trim()) throw new InboxError('Informe início e fim do trecho.');
            const a = Number(from), z = Number(to), duration = z - a;
            const limit = withoutSound ? MAX_SECONDS : MAX_SOUND_SECONDS;
            if (!Number.isFinite(a) || !Number.isFinite(z) || a < 0 || duration < 0.2 - 1e-9 || duration > limit + 1e-9) throw new InboxError('Escolha um trecho válido de até ' + limit + ' segundos.');
            startSeconds = a; maxSeconds = Math.min(limit, Math.max(0.2, duration)); customClip = true;
          } else throw new InboxError('Opção de corte inválida.');
        }
        if (options.panel && target) release = cooldown.begin(target);
        const data = await readBody(req, options.maxFileBytes);
        if (!data.length) throw new InboxError('O arquivo veio vazio.');
        const file: InboxFile = { data, name, target, withoutSound, creator, startSeconds, maxSeconds, customClip, type: String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase(), fit };
        result = await inOrder(() => options.handleFile(file));
        if (options.panel && target) cooldown.complete(target);
      }
      reply(200, { ok: true, comSom: result.withSound, para: result.to, ...(options.panel ? { cooldown: WEB_COOLDOWN_SECONDS } : {}), ...(result.notice ? { aviso: result.notice } : {}) });
    } catch (error) {
      req.resume();
      if (error instanceof InboxError) { reply(error.status, { ok: false, erro: error.message, ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }) }, error.retryAfter); return; }
      options.onError?.(error);
      reply(500, { ok: false, erro: options.panel ? 'Não foi possível gerar ou enviar a figurinha. Tente novamente.' : error instanceof Error ? error.message : 'Falha ao mandar a figurinha.' });
    } finally { release?.(); }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.listen(options.port, '127.0.0.1');
  return server;
}

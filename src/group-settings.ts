/**
 * Grupos e privado: ONDE o bot responde e como ele se comporta em cada grupo (o ALLOWED_NUMBERS diz QUEM).
 *
 * Cada grupo tem:
 * - estado: "ativo" (responde) ou "silenciado" (fica no grupo, calado);
 * - só adms: só os administradores do grupo usam o bot ali;
 * - auto-figurinha: toda foto, GIF ou vídeo curto mandado no grupo vira figurinha;
 * - nome do pacote das figurinhas feitas ali.
 *
 * Regras gerais: o estado dos grupos NOVOS (NEW_GROUPS) e se as conversas privadas funcionam (PRIVATE_CHATS).
 * Na primeira vez (sem dados/grupos.json), os grupos em que o bot já está ficam ativos, como antes.
 * Fica em dados/grupos.json: só ids de grupo e as escolhas, nenhum telefone nem conteúdo de mensagem.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type GroupState = 'ativo' | 'silenciado';
export type GroupConfig = {
  state: GroupState;
  /** Só os administradores do grupo usam o bot ali. */
  adminsOnly?: boolean;
  /** Toda foto, GIF ou vídeo curto mandado no grupo vira figurinha. */
  auto?: boolean;
  /** Nome do pacote das figurinhas feitas no grupo (vazio = o padrão do bot). */
  pack?: string;
  publisher?: string;
};
type SavedFile = { initialized: boolean; groups: Record<string, GroupConfig> };

export const isGroupJid = (jid: string | null | undefined): jid is string => !!jid?.endsWith('@g.us');

/** "ativos"/"ativo" → ativo; "silenciados"/"silenciado"/"calados" → silenciado. */
export function parseGroupState(value: string | undefined): GroupState | undefined {
  const v = value?.trim().toLowerCase() ?? '';
  if (/^(ativos?|ligados?|on|sim)$/.test(v)) return 'ativo';
  if (/^(silenciados?|calados?|mudos?|desligados?|off|nao|não)$/.test(v)) return 'silenciado';
  return undefined;
}

/** Código do convite de "https://chat.whatsapp.com/AbC123..." (ou o código sozinho). */
export function parseInviteCode(text: string): string | undefined {
  const link = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{16,32})/i.exec(text);
  if (link) return link[1];
  const bare = text.trim().split(/\s+/)[1];
  return bare && /^[A-Za-z0-9]{20,32}$/.test(bare) ? bare : undefined;
}

/**
 * Alvo de um comando do dono no privado: "!silenciar 3" → 3; "!silenciar todos" → 'todos'.
 * Devolve também o resto do texto (depois do alvo), para "!auto 3 on" e "!pacote 3 Nome | Autor".
 */
export function parseTarget(text: string): { target?: number | 'todos'; rest: string } {
  const parts = text.trim().split(/\s+/).slice(1);
  const first = parts[0]?.toLowerCase();
  if (first && /^\d{1,3}$/.test(first) && Number(first) > 0) return { target: Number(first), rest: parts.slice(1).join(' ') };
  if (first === 'todos') return { target: 'todos', rest: parts.slice(1).join(' ') };
  return { rest: parts.join(' ') };
}

export class GroupSettings {
  /** Estado dos grupos em que o bot entrar daqui para frente. */
  newGroups: GroupState;
  privateChats: boolean;
  /** Já registrou os grupos em que o bot estava (para eles continuarem ativos). */
  initialized = false;
  private readonly groups = new Map<string, GroupConfig>();
  private readonly file: string | undefined;

  constructor(dir: string | undefined, options: { newGroups?: string; privateChats?: string } = {}) {
    this.newGroups = parseGroupState(options.newGroups) ?? 'ativo';
    this.privateChats = !/^(false|nao|não|off|0)$/i.test(options.privateChats?.trim() ?? '');
    this.file = dir ? join(dir, 'grupos.json') : undefined;
    if (!this.file) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as SavedFile;
      this.initialized = !!saved.initialized;
      for (const [jid, config] of Object.entries(saved.groups ?? {}))
        if (isGroupJid(jid) && (config?.state === 'ativo' || config?.state === 'silenciado')) this.groups.set(jid, config);
    } catch { /* primeira vez */ }
  }

  /** Configuração do grupo (sem registrar, se ainda não for conhecido). */
  get(jid: string): GroupConfig {
    return this.groups.get(jid) ?? { state: this.initialized ? this.newGroups : 'ativo' };
  }

  has(jid: string): boolean { return this.groups.has(jid); }

  /** Registra um grupo que apareceu agora (com o estado dos grupos novos). Devolve true se era novo. */
  ensure(jid: string): boolean {
    if (!isGroupJid(jid) || this.groups.has(jid)) return false;
    this.groups.set(jid, this.get(jid));
    this.save();
    return true;
  }

  /** Primeira vez: os grupos em que o bot já está continuam ativos (como antes desta função existir). */
  adopt(jids: string[]): void {
    if (this.initialized) return;
    for (const jid of jids) if (isGroupJid(jid) && !this.groups.has(jid)) this.groups.set(jid, { state: 'ativo' });
    this.initialized = true;
    this.save();
  }

  update(jid: string, patch: Partial<GroupConfig>): GroupConfig {
    const config = { ...this.get(jid), ...patch };
    for (const key of Object.keys(config) as (keyof GroupConfig)[]) if (config[key] === undefined || config[key] === false || config[key] === '') delete config[key];
    this.groups.set(jid, config);
    this.save();
    return config;
  }

  /** O bot saiu do grupo: esquece as escolhas dele. */
  forget(jid: string): void {
    if (this.groups.delete(jid)) this.save();
  }

  /** O bot responde nesta conversa para quem não cuida do bot (sem contar só adms e pausas)? */
  answersIn(jid: string | null | undefined): boolean {
    if (!jid) return false;
    return isGroupJid(jid) ? this.get(jid).state === 'ativo' : this.privateChats;
  }

  get silencedCount(): number {
    return [...this.groups.values()].filter(g => g.state === 'silenciado').length;
  }

  /** Uma linha para o "status": "2 grupo(s) silenciado(s) · grupos novos: ativos · privado: sim". */
  summary(): string {
    const silenced = this.silencedCount;
    return `${silenced ? `${silenced} grupo(s) silenciado(s)` : 'todos os grupos ativos'} · grupos novos: ${this.newGroups}s · privado: ${this.privateChats ? 'sim' : 'não'}`;
  }

  get isDefault(): boolean { return !this.silencedCount && this.newGroups === 'ativo' && this.privateChats; }

  save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify({ initialized: this.initialized, groups: Object.fromEntries(this.groups) } satisfies SavedFile, null, 1));
      renameSync(temp, this.file);
    } catch { /* sem disco: vale só até reiniciar */ }
  }
}

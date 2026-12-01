/**
 * Em quais conversas o bot responde (o ALLOWED_NUMBERS diz QUEM pode usar; aqui é ONDE).
 *
 * Grupos, em dois modos:
 * - "todos" (padrão): responde em todo grupo, menos nos bloqueados (BLOCKED_GROUPS).
 * - "lista": responde só nos liberados (ALLOWED_GROUPS). `ALLOWED_GROUPS=nenhum` = em nenhum grupo.
 * Conversas privadas: ligadas por padrão; `PRIVATE_CHATS=false` desliga.
 *
 * Quem cuida do bot é sempre atendido, em qualquer conversa (isso fica em bot.ts).
 * Os comandos !liberar/!bloquear mudam o modo do jeito que a pessoa espera, e o bot grava o resultado no .env.
 */

/** Valor de ALLOWED_GROUPS para "nenhum grupo". */
export const NO_GROUPS = 'nenhum';

export type GroupMode = 'todos' | 'lista';
export type AllowOutcome = 'ja-liberado' | 'desbloqueado' | 'liberado' | 'so-liberados';
export type BlockOutcome = 'ja-bloqueado' | 'bloqueado' | 'removido' | 'nenhum';
export type ChatSettings = { allowedGroups?: string; blockedGroups?: string; privateChats?: string };

export const isGroupJid = (jid: string | null | undefined): jid is string => !!jid?.endsWith('@g.us');

/** "120363012345678901@g.us", ou só os números (sem o @g.us). Devolve undefined se não for id de grupo. */
export function normalizeGroupId(value: string): string | undefined {
  const id = value.trim().toLowerCase();
  if (!id) return undefined;
  const full = id.includes('@') ? id : `${id}@g.us`;
  return /^[0-9]+(-[0-9]+)?@g\.us$/.test(full) ? full : undefined;
}

function parseList(value: string | undefined): { ids: Set<string>; invalid: string[] } {
  const ids = new Set<string>(), invalid: string[] = [];
  for (const item of (value ?? '').split(/[,;\s]+/).filter(Boolean)) {
    const id = normalizeGroupId(item);
    if (id) ids.add(id); else invalid.push(item);
  }
  return { ids, invalid };
}

export class ChatFilter {
  mode: GroupMode;
  /** No modo "lista": onde responde. */
  readonly allowed: Set<string>;
  /** No modo "todos": onde NÃO responde. */
  readonly blocked: Set<string>;
  privateChats: boolean;
  /** Itens do .env que não são id de grupo (para avisar ao abrir). */
  readonly invalid: string[];

  constructor(settings: ChatSettings = {}) {
    const rawAllowed = settings.allowedGroups?.trim() ?? '';
    const none = rawAllowed.toLowerCase() === NO_GROUPS;
    const allowed = parseList(none ? '' : rawAllowed), blocked = parseList(settings.blockedGroups);
    this.allowed = allowed.ids;
    this.blocked = blocked.ids;
    this.invalid = [...allowed.invalid, ...blocked.invalid];
    this.mode = none || this.allowed.size ? 'lista' : 'todos';
    this.privateChats = !/^(false|nao|não|off|0)$/i.test(settings.privateChats?.trim() ?? '');
  }

  /** O bot responde nesta conversa (para quem não cuida do bot)? */
  allows(jid: string | null | undefined): boolean {
    if (!jid) return false;
    if (!isGroupJid(jid)) return this.privateChats;
    return this.mode === 'todos' ? !this.blocked.has(jid) : this.allowed.has(jid);
  }

  /** !liberar dentro de um grupo. No modo "todos", liberar um grupo que já funciona passa para "só os liberados". */
  allow(jid: string): AllowOutcome {
    if (this.mode === 'todos') {
      if (this.blocked.delete(jid)) return 'desbloqueado';
      this.mode = 'lista';
      this.allowed.clear();
      this.blocked.clear();
      this.allowed.add(jid);
      return 'so-liberados';
    }
    if (this.allowed.has(jid)) return 'ja-liberado';
    this.allowed.add(jid);
    return 'liberado';
  }

  /** !bloquear dentro de um grupo. */
  block(jid: string): BlockOutcome {
    if (this.mode === 'todos') {
      if (this.blocked.has(jid)) return 'ja-bloqueado';
      this.blocked.add(jid);
      return 'bloqueado';
    }
    if (!this.allowed.delete(jid)) return 'ja-bloqueado';
    return this.allowed.size ? 'removido' : 'nenhum';
  }

  /** !grupos todos / !grupos nenhum: começa do zero. */
  reset(to: 'todos' | 'nenhum'): void {
    this.mode = to === 'todos' ? 'todos' : 'lista';
    this.allowed.clear();
    this.blocked.clear();
  }

  /** Está tudo no padrão (responde em todo lugar)? */
  get isDefault(): boolean {
    return this.mode === 'todos' && !this.blocked.size && this.privateChats;
  }

  /** O que gravar no .env para reabrir igual. */
  envValues(): Record<'ALLOWED_GROUPS' | 'BLOCKED_GROUPS' | 'PRIVATE_CHATS', string> {
    return {
      ALLOWED_GROUPS: this.mode === 'todos' ? '' : this.allowed.size ? [...this.allowed].join(',') : NO_GROUPS,
      BLOCKED_GROUPS: this.mode === 'todos' ? [...this.blocked].join(',') : '',
      PRIVATE_CHATS: String(this.privateChats),
    };
  }

  /** Uma linha para o "status" e para o início: "todos os grupos · conversas privadas: sim". */
  summary(): string {
    const groups = this.mode === 'todos'
      ? this.blocked.size ? `todos os grupos, menos ${this.blocked.size} bloqueado(s)` : 'todos os grupos'
      : this.allowed.size ? `só ${this.allowed.size} grupo(s) liberado(s)` : 'nenhum grupo';
    return `${groups} · conversas privadas: ${this.privateChats ? 'sim' : 'não'}`;
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatFilter, normalizeGroupId } from '../src/chat-filter.js';
import { ADMIN_HELP_TEXT, HELP_TEXT, parseCommand, parseOnOff, parseUpdateAction } from '../src/commands.js';

const A = '120363000000000001@g.us', B = '120363000000000002@g.us', C = '120363000000000003@g.us';
const PRIVATE = '5511999998888@s.whatsapp.net', LID = '123456789@lid';

test('filtro: sem configuração responde em tudo (como antes)', () => {
  const filter = new ChatFilter();
  assert.ok(filter.isDefault);
  for (const jid of [A, B, PRIVATE, LID]) assert.ok(filter.allows(jid));
  assert.equal(filter.allows(undefined), false);
  assert.deepEqual(filter.envValues(), { ALLOWED_GROUPS: '', BLOCKED_GROUPS: '', PRIVATE_CHATS: 'true' });
});

test('filtro: lê o .env (lista, bloqueados, nenhum, privado off, ids sem @g.us e lixo)', () => {
  const list = new ChatFilter({ allowedGroups: `${A}, 120363000000000002`, privateChats: 'false' });
  assert.equal(list.mode, 'lista');
  assert.ok(list.allows(A) && list.allows(B));
  assert.ok(!list.allows(C));
  assert.ok(!list.allows(PRIVATE) && !list.allows(LID), 'privado desligado');

  const blocked = new ChatFilter({ blockedGroups: B });
  assert.equal(blocked.mode, 'todos');
  assert.ok(blocked.allows(A) && !blocked.allows(B) && blocked.allows(PRIVATE));

  const none = new ChatFilter({ allowedGroups: 'nenhum' });
  assert.ok(!none.allows(A) && none.allows(PRIVATE));
  assert.equal(none.envValues().ALLOWED_GROUPS, 'nenhum');

  const junk = new ChatFilter({ allowedGroups: 'Amigos,5511999998888@s.whatsapp.net' });
  assert.deepEqual(junk.invalid, ['Amigos', '5511999998888@s.whatsapp.net']);
  assert.equal(junk.mode, 'todos', 'só lixo: continua em todos, e avisa');
  assert.equal(normalizeGroupId(' 120363000000000001 '), A);
  assert.equal(normalizeGroupId('1234567890-1600000000@g.us'), '1234567890-1600000000@g.us', 'grupo de formato antigo');
});

test('!liberar: no modo "todos" passa a responder só nos liberados; depois vai somando', () => {
  const filter = new ChatFilter();
  assert.equal(filter.allow(A), 'so-liberados');
  assert.ok(filter.allows(A) && !filter.allows(B), 'os outros grupos ficam calados');
  assert.ok(filter.allows(PRIVATE), 'privado não muda');
  assert.equal(filter.allow(B), 'liberado');
  assert.equal(filter.allow(B), 'ja-liberado');
  assert.deepEqual(filter.envValues(), { ALLOWED_GROUPS: `${A},${B}`, BLOCKED_GROUPS: '', PRIVATE_CHATS: 'true' });
});

test('!bloquear: no modo "todos" cala só aquele grupo; na lista tira, e tirar o último vira "nenhum"', () => {
  const all = new ChatFilter();
  assert.equal(all.block(B), 'bloqueado');
  assert.equal(all.block(B), 'ja-bloqueado');
  assert.ok(all.allows(A) && !all.allows(B));
  assert.equal(all.allow(B), 'desbloqueado', '!liberar num grupo bloqueado só o desbloqueia');
  assert.equal(all.mode, 'todos');
  assert.ok(all.allows(C));

  const list = new ChatFilter({ allowedGroups: `${A},${B}` });
  assert.equal(list.block(C), 'ja-bloqueado');
  assert.equal(list.block(A), 'removido');
  assert.equal(list.block(B), 'nenhum');
  assert.ok(!list.allows(A) && !list.allows(B) && !list.allows(C));
  // Reabrindo com o que foi gravado, continua em nenhum (e não volta a "todos").
  const saved = list.envValues();
  const reopened = new ChatFilter({ allowedGroups: saved.ALLOWED_GROUPS, blockedGroups: saved.BLOCKED_GROUPS, privateChats: saved.PRIVATE_CHATS });
  assert.equal(reopened.mode, 'lista');
  assert.ok(!reopened.allows(A));
});

test('!grupos todos / nenhum recomeçam; o resumo diz onde responde', () => {
  const filter = new ChatFilter({ allowedGroups: A, privateChats: 'false' });
  assert.equal(filter.summary(), 'só 1 grupo(s) liberado(s) · conversas privadas: não');
  filter.reset('todos');
  assert.ok(filter.allows(B));
  filter.block(C);
  assert.equal(filter.summary(), 'todos os grupos, menos 1 bloqueado(s) · conversas privadas: não');
  filter.reset('nenhum');
  assert.ok(!filter.allows(A) && !filter.allows(C));
  assert.equal(filter.summary(), 'nenhum grupo · conversas privadas: não');
  filter.privateChats = true;
  assert.ok(filter.allows(PRIVATE));
});

test('comandos de onde responder e on/off', () => {
  assert.equal(parseCommand('!liberar'), 'liberar');
  assert.equal(parseCommand('!bloquear'), 'bloquear');
  assert.equal(parseCommand('!grupos todos'), 'grupos');
  assert.equal(parseCommand('!privado off'), 'privado');
  assert.equal(parseOnOff('OFF'), false);
  assert.equal(parseOnOff('ligar'), true);
  assert.equal(parseOnOff('talvez'), undefined);
  assert.equal(parseUpdateAction('!atualizar off'), 'desligar');
  assert.equal(parseUpdateAction('!atualizar'), 'agora');
  assert.equal(parseUpdateAction('!atualizar x'), undefined);
  assert.ok(ADMIN_HELP_TEXT.includes('!liberar'), 'só o dono vê no !ajuda');
  assert.ok(!HELP_TEXT.includes('!liberar'));
});

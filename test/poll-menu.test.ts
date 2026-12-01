import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { aesEncryptGCM, hmacSign, proto, type WAMessage } from '@whiskeysockets/baileys';
import { newPollSecret, PollMenus, pollValues, type PollMenu } from '../src/poll-menu.js';

const BOT = '5562900000000@s.whatsapp.net', BOT_LID = '111111111111111@lid';
const GROUP = '120363000000000001@g.us', VOTER = '5562911112222@s.whatsapp.net', VOTER_LID = '222222222222222@lid';

/** Cifra um voto como o celular de quem vota faz (o contrário do decryptPollVote do Baileys). */
function encryptVote(options: string[], ctx: { pollId: string; creator: string; voter: string; secret: Uint8Array }) {
  const sign = Buffer.concat([Buffer.from(ctx.pollId), Buffer.from(ctx.creator), Buffer.from(ctx.voter), Buffer.from('Poll Vote'), new Uint8Array([1])]);
  const key0 = hmacSign(ctx.secret, new Uint8Array(32), 'sha256');
  const key = hmacSign(sign, key0, 'sha256');
  const iv = randomBytes(12);
  const payload = proto.Message.PollVoteMessage.encode({
    selectedOptions: options.map(label => createHash('sha256').update(Buffer.from(label)).digest()),
  }).finish();
  return { encPayload: aesEncryptGCM(payload, key, iv, Buffer.from(`${ctx.pollId}\u0000${ctx.voter}`)), encIv: iv };
}

function voteMessage(pollId: string, vote: ReturnType<typeof encryptVote>, key: WAMessage['key'], id = randomBytes(6).toString('hex')): WAMessage {
  return { key: { ...key, id }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: pollId, remoteJid: key.remoteJid }, vote } } };
}

function menu(secret: Uint8Array, createdAt = Date.now()): PollMenu {
  return {
    chat: GROUP, kind: 'grupo', target: GROUP, who: 'adm', secret, createdAt,
    options: [{ label: '🔇 Silenciar o bot aqui', action: 'silenciar' }, { label: '🤖 Ligar a auto-figurinha', action: 'auto-on' }],
  };
}

test('enquete: lê o voto de um grupo com @lid (tenta as combinações de ids até a chave bater)', () => {
  const polls = new PollMenus();
  const secret = newPollSecret();
  polls.register('POLL1', menu(secret));
  // Em grupo com @lid o celular cifra com o @lid do bot e o @lid de quem votou.
  const vote = encryptVote(['🤖 Ligar a auto-figurinha'], { pollId: 'POLL1', creator: BOT_LID, voter: VOTER_LID, secret });
  const result = polls.readVote(voteMessage('POLL1', vote, { remoteJid: GROUP, participant: VOTER_LID, participantAlt: VOTER }), [`5562900000000:12@s.whatsapp.net`, BOT_LID]);
  assert.equal(result.status, 'ok');
  assert.equal(result.status === 'ok' && result.option.action, 'auto-on');
});

test('enquete: tirar o voto é ignorado; voto repetido logo em seguida também; enquete velha avisa; outra enquete não', () => {
  const polls = new PollMenus(10 * 60_000);
  const secret = newPollSecret();
  const now = Date.now();
  polls.register('P', menu(secret, now));
  const key = { remoteJid: GROUP, participant: VOTER };
  const ctx = { pollId: 'P', creator: BOT, voter: VOTER, secret };
  const pick = encryptVote(['🔇 Silenciar o bot aqui'], ctx);
  assert.equal(polls.readVote(voteMessage('P', pick, key), [BOT], now).status, 'ok');
  assert.equal(polls.readVote(voteMessage('P', pick, key), [BOT], now + 1000).status, 'repetido', 'o mesmo voto chegou duas vezes');
  assert.equal(polls.readVote(voteMessage('P', encryptVote([], ctx), key), [BOT], now + 2000).status, 'desmarcou');
  assert.equal(polls.readVote(voteMessage('P', pick, key), [BOT], now + 10_000).status, 'ok', 'votou de novo depois: vale');
  assert.equal(polls.readVote(voteMessage('P', pick, key), [BOT], now + 11 * 60_000).status, 'expirada');
  assert.equal(polls.readVote(voteMessage('OUTRA', pick, key), [BOT], now).status, 'desconhecida');
  // Chave errada (enquete de outra pessoa com o mesmo id, por exemplo): não dá para ler.
  const wrong = encryptVote(['🔇 Silenciar o bot aqui'], { ...ctx, secret: newPollSecret() });
  assert.equal(polls.readVote(voteMessage('P', wrong, key), [BOT], now).status, 'ilegivel');
});

test('enquete: no máximo 12 opções, com o texto curto', () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ label: `${i + 1}. ${'x'.repeat(200)}`, action: `abrir:${i}` }));
  const values = pollValues(many);
  assert.equal(values.length, 12);
  assert.ok(values.every(v => v.length <= 100));
});

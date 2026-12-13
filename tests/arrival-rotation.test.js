const test = require('node:test');
const assert = require('node:assert/strict');
const { db, reset, install } = require('./helpers/memory-prisma');
install();

const ranking = require('../src/services/leadRankingService');
const rotation = require('../src/services/salesRotationService');
const whatsapp = require('../src/services/whatsappService');

const jid = '5511999999999@s.whatsapp.net';

function seed(chat = {}) {
  reset();
  db.company.push({ id: 'arrival', is_active: true, expires_at: null });
  db.instance.push({ id: 'store', company_id: 'arrival' }, { id: 'chip', company_id: 'arrival', user_id: 's1' });
  db.settings.push({ company_id: 'arrival', ai_enabled: true, ai_provider: 'openai' });
  db.chat.push({ id: 'chat1', company_id: 'arrival', instance_id: 'store', remote_jid: jid, client_name: 'Cliente', client_phone: '5511999999999', status: 'iniciada', ai_active: true, tags: [], ...chat });
}

function harness(t, { open }) {
  t.mock.method(ranking, 'duringStoreHours', () => open);
  t.mock.method(require('../src/services/flowService'), 'handleIncoming', async () => false);
  const ai = t.mock.method(require('../src/services/aiService'), 'runAiAttendant', async () => ({ message: 'O iPhone 15 custa R$ 4.000.', handoff_requested: false }));
  const handoff = t.mock.method(rotation, 'handoffToHuman', async id => {
    Object.assign(db.chat.find(c => c.id === id), { status: rotation.INTEREST, assigned_to: 's2' });
    return db.chat.find(c => c.id === id);
  });
  const sent = [];
  const connections = whatsapp.getActiveConnections();
  for (const id of ['store', 'chip']) connections[id] = { connectionStatus: 'open', sock: { user: { id: '5511000000000@s.whatsapp.net' }, async sendMessage(to, content, options) { sent.push(content.text); return { key: { id: options?.messageId || 'x' } }; } } };
  t.after(() => { delete connections.store; delete connections.chip; });
  return { ai, handoff, sent };
}

test('during store hours a new client goes straight to the seller rotation and the AI still answers', async t => {
  seed();
  const { ai, handoff, sent } = harness(t, { open: true });
  await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Quanto custa o iPhone 15?', null, 'store', 'arrival');
  assert.equal(handoff.mock.callCount(), 1);
  assert.deepEqual(handoff.mock.calls[0].arguments.slice(0, 2), ['chat1', 'arrival']);
  assert.equal(ai.mock.callCount(), 1);
  assert.equal(ai.mock.calls[0].arguments[0].status, rotation.INTEREST, 'a IA sabe que o atendimento ja foi encaminhado');
  assert.ok(sent.includes('O iPhone 15 custa R$ 4.000.'));
  assert.equal(db.chat[0].ai_active, true);
});

test('a client already in the rotation is not sent again', async t => {
  seed({ status: rotation.INTEREST, assigned_to: 's2' });
  const { handoff, ai } = harness(t, { open: true });
  await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'E a cor preta?', null, 'store', 'arrival');
  assert.equal(handoff.mock.callCount(), 0);
  assert.equal(ai.mock.callCount(), 1);
});

test('outside store hours the client follows the normal flow without the rotation', async t => {
  seed();
  const { handoff, ai } = harness(t, { open: false });
  await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Quanto custa o iPhone 15?', null, 'store', 'arrival');
  assert.equal(handoff.mock.callCount(), 0);
  assert.equal(ai.mock.callCount(), 1);
  assert.equal(db.chat[0].status, 'iniciada');
});

test('a chat with the AI turned off by the team is not pulled into the rotation', async t => {
  seed({ ai_active: false });
  const { handoff } = harness(t, { open: true });
  await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Oi', null, 'store', 'arrival');
  assert.equal(handoff.mock.callCount(), 0);
});

test('the store-hours window is Monday to Saturday, 9h to 18h Brasilia', () => {
  const brt = value => new Date(value + '-03:00');
  assert.equal(ranking.duringStoreHours(brt('2026-12-14T09:00:00')), true);
  assert.equal(ranking.duringStoreHours(brt('2026-12-14T08:59:00')), false);
  assert.equal(ranking.duringStoreHours(brt('2026-12-19T17:59:00')), true);
  assert.equal(ranking.duringStoreHours(brt('2026-12-14T18:00:00')), false);
  assert.equal(ranking.duringStoreHours(brt('2026-12-13T11:00:00')), false);
});

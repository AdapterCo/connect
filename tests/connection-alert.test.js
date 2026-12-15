const test = require('node:test');
const assert = require('node:assert/strict');
const { db, reset, install } = require('./helpers/memory-prisma');
install();

const alerts = require('../src/services/connectionAlertService');
const whatsapp = require('../src/services/whatsappService');

function seed(t) {
  reset();
  alerts._pending.clear();
  alerts._alerted.clear();
  db.company.push({ id: 'c1', is_active: true, expires_at: null });
  db.instance.push({ id: 'store', company_id: 'c1', name: 'Loja', user_id: null }, { id: 'backup', company_id: 'c1', name: 'Reserva', user_id: null });
  db.user.push(
    { id: 'a1', company_id: 'c1', role: 'admin', phone: '21985080634' },
    { id: 's1', company_id: 'c1', role: 'seller', phone: '21911112222' }
  );
  const sent = [];
  const pushes = [];
  t.mock.method(require('../src/services/pushService'), 'send', async (userId, _c, text) => { pushes.push([userId, text]); });
  t.mock.method(require('../src/models/Log'), 'add', async () => {});
  const connections = whatsapp.getActiveConnections();
  connections.backup = { companyId: 'c1', connectionStatus: 'open', sock: { user: { id: '5511000000000@s.whatsapp.net' }, async sendMessage(to, content, options) { sent.push([to, content.text]); return { key: { id: options?.messageId || 'x' } }; } } };
  connections.store = { companyId: 'c1', connectionStatus: 'disconnected' };
  t.after(() => { delete connections.backup; delete connections.store; alerts._pending.forEach(clearTimeout); alerts._pending.clear(); });
  return { sent, pushes, connections };
}

test('a logout warns the managers right away through another connected number', async t => {
  const { sent, pushes } = seed(t);
  await alerts.alertNow('store', 'c1', 'logout');
  assert.deepEqual(pushes.map(p => p[0]), ['a1'], 'so gestores recebem');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], '5521985080634@s.whatsapp.net');
  assert.match(sent[0][1], /"Loja" foi desconectado/);
});

test('a short drop that reconnects within the grace time warns nobody', async t => {
  const { sent, pushes, connections } = seed(t);
  alerts.lost('store', 'c1');
  assert.ok(alerts._pending.has('store'));
  connections.store.connectionStatus = 'open';
  alerts.restored('store', 'c1');
  assert.equal(alerts._pending.has('store'), false);
  await alerts.alertNow('store', 'c1', 'drop');
  assert.equal(sent.length + pushes.length, 0);
});

test('a drop still down after the grace time warns once, even with repeated retries', async t => {
  const { sent } = seed(t);
  await alerts.alertNow('store', 'c1', 'drop');
  alerts.lost('store', 'c1');
  assert.equal(alerts._pending.has('store'), false, 'ja avisado: nao agenda outro aviso');
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /fora do ar há mais de 5 minutos/);
});

test('a disconnect made by the team cancels the pending warning', async t => {
  seed(t);
  alerts.lost('store', 'c1');
  alerts.cancel('store');
  assert.equal(alerts._pending.has('store'), false);
});

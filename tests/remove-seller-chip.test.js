const test = require('node:test');
const assert = require('node:assert/strict');
const { db, reset, install } = require('./helpers/memory-prisma');
install();

const whatsapp = require('../src/services/whatsappService');
const userController = require('../src/controllers/userController');

function seed() {
  reset();
  db.company.push({ id: 'c1', is_active: true, expires_at: null, max_users: 3 });
  db.user.push(
    { id: 'a1', company_id: 'c1', name: 'Admin', role: 'admin', username: 'admin' },
    { id: 's1', company_id: 'c1', name: 'Vendedor', role: 'seller', username: 'vendedor', phone: '21911112222' }
  );
}

async function remove(t, userId) {
  const stopped = [];
  t.mock.method(whatsapp, 'stopWhatsAppInstance', async (id, clear) => { stopped.push([id, clear]); });
  t.mock.method(require('../src/models/Log'), 'add', async () => {});
  let status = 200, body;
  await userController.deleteUser(
    { params: { id: userId }, user: { id: 'a1', role: 'admin', name: 'Admin', company_id: 'c1' } },
    { status(code) { status = code; return this; }, json(data) { body = data; return this; } }
  );
  return { status, body, stopped };
}

test('removing a seller who owns a WhatsApp chip never turns that chip into a store number', async t => {
  seed();
  db.instance.push({ id: 'chip', company_id: 'c1', user_id: 's1', status: 'connected' });
  const { status, stopped } = await remove(t, 's1');
  assert.equal(status, 200);
  const seller = db.user.find(user => user.id === 's1');
  assert.ok(seller, 'o cadastro e arquivado, nao apagado');
  assert.equal(seller.role, 'removed');
  assert.equal(db.instance[0].user_id, 's1', 'o chip continua do vendedor removido, nao vira numero da loja');
  assert.deepEqual(stopped, [['chip', true]], 'o chip e desligado e a sessao apagada');
});

test('a seller without a chip and without history is deleted for real', async t => {
  seed();
  const { status, stopped } = await remove(t, 's1');
  assert.equal(status, 200);
  assert.equal(db.user.find(user => user.id === 's1'), undefined);
  assert.deepEqual(stopped, []);
});

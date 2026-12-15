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
  assert.equal(db.instance[0].status, 'archived', 'o chip e arquivado e libera a vaga do plano');
});

test('a seller without a chip and without history is deleted for real', async t => {
  seed();
  const { status, stopped } = await remove(t, 's1');
  assert.equal(status, 200);
  assert.equal(db.user.find(user => user.id === 's1'), undefined);
  assert.deepEqual(stopped, []);
});

const Instance = require('../src/models/Instance');

test('deleting a connection with conversations archives it: chats are kept and the plan slot is freed', async () => {
  seed();
  db.company[0].max_instances = 1;
  db.instance.push({ id: 'chip', company_id: 'c1', user_id: null, status: 'connected', name: 'Loja' });
  db.chat.push({ id: 'chat1', company_id: 'c1', instance_id: 'chip', client_name: 'Cliente', client_phone: '5511999999999', status: 'iniciada', tags: [] });
  assert.equal(await Instance.remove('chip', 'c1'), 'archived');
  assert.equal(db.chat.length, 1, 'a conversa continua guardada');
  assert.equal(db.instance[0].status, 'archived');
  // A vaga foi liberada: da para criar outra conexao mesmo com limite 1.
  await Instance.create({ id: 'novo', name: 'Novo' }, 'c1');
  assert.equal(db.instance.length, 2);
  // Reativar a arquivada respeita o limite do plano.
  await assert.rejects(Instance.reactivate('chip', 'c1'), /Limite de conexões/);
  db.company[0].max_instances = 2;
  await Instance.reactivate('chip', 'c1');
  assert.equal(db.instance[0].status, 'disconnected');
});

test('a late WhatsApp status event never unarchives a connection', async () => {
  seed();
  db.instance.push({ id: 'chip', company_id: 'c1', user_id: null, status: 'archived' });
  await Instance.updateStatus('chip', 'connected', '5511', 'c1');
  assert.equal(db.instance[0].status, 'archived');
});

test('a connection without conversations is deleted for real', async () => {
  seed();
  db.instance.push({ id: 'chip', company_id: 'c1', user_id: null, status: 'disconnected' });
  assert.equal(await Instance.remove('chip', 'c1'), 'deleted');
  assert.equal(db.instance.length, 0);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { db, prisma, reset, install } = require('./helpers/memory-prisma');
install();
const { parseExport, selection, planMessages } = require('../src/services/whatsappExportRecovery');
const input = { customer: 'Cliente', phone: '+55 (21) 99999-0000', from: '2026-11-29', to: '2026-11-29' };
const now = new Date('2026-12-01T22:00:00Z');
const onlyCustomer = '29/11/2026 10:05 - Cliente: Tem a Cytron?\n29/11/2026 10:06 - Cliente: <Mídia oculta>';

test('reads Brazilian Android and iOS text and retains time, direction and multiline content', () => {
  const text = '29/11/26, 09:59 - As mensagens são protegidas pela criptografia.\n' +
    onlyCustomer + '\n[29/11/2026, 10:07:22] Loja: Oi!\nComo posso ajudar?';
  const parsed = parseExport(text);
  assert.deepEqual(parsed.participants, ['Cliente', 'Loja']);
  const result = selection(parsed, input, now);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.messages, [
    { sender: 'client', timestamp: new Date('2026-11-29T13:05:00Z'), text: 'Tem a Cytron?' },
    { sender: 'attendant', timestamp: new Date('2026-11-29T13:07:22Z'), text: 'Oi!\nComo posso ajudar?' },
  ]);
  assert.equal(result.exportReply, true);
  assert.throws(() => parseExport('29/11/26, 09:59 - Você criou este grupo\n' + onlyCustomer), /conversa individual/);
  assert.throws(() => parseExport('30/02/26, 09:59 - Cliente: Teste'), /data inválida/);
  assert.throws(() => selection(parseExport('29/11/2026 10:05 - +55 21 99999-0001: Oi'), { ...input, customer: '+55 21 99999-0001' }, now), /não corresponde/);
});

test('a reply outside the import window protects against queueing a contact already answered', () => {
  const selected = selection(parseExport(onlyCustomer + '\n30/11/2026 09:00 - Loja: Respondido segunda'), input, now);
  assert.equal(selected.messages.length, 1);
  assert.equal(selected.exportReply, true);
});

test('deduplication compares direction, minute and exact text while preserving intentional repeats', () => {
  const messages = selection(parseExport(onlyCustomer), input, now).messages;
  const existing = [{ ...messages[0], timestamp: new Date('2026-11-29T13:05:35Z') }];
  const pending = planMessages('chat', [...messages, ...messages], existing);
  assert.equal(pending.length, 1);
  assert.match(pending[0].id, /^wa-import-/);
  assert.deepEqual(planMessages('chat', [...messages, ...messages], [...existing, ...pending]), []);
});

test('history recovery previews without writes, rejects other lines and queues only by explicit opt-in', async t => {
  reset();
  db.company.push({ id: 'c1', is_active: true }, { id: 'c2', is_active: true });
  db.user.push({ id: 'manager', name: 'Gestora', role: 'admin', company_id: 'c1' }, { id: 'seller', role: 'seller', company_id: 'c1' });
  db.instance.push({ id: 'store', company_id: 'c1' }, { id: 'foreign', company_id: 'c2' });
  prisma.message.createMany = async ({ data }) => {
    db.message.push(...data.map(message => ({ is_note: false, is_ai: false, is_scheduled: false, ...message })));
    return { count: data.length };
  };
  t.after(() => { delete prisma.message.createMany; });
  const { generateToken } = require('../src/config/auth');
  const server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (line, action, body, user = db.user[0]) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/instances/${line}/recover-history/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + generateToken(user) },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const body = { ...input, text: onlyCustomer };
  assert.equal((await call('foreign', 'preview', body)).status, 404);
  assert.equal((await call('store', 'preview', body, db.user[1])).status, 403);
  const first = await call('store', 'preview', body);
  assert.equal(first.status, 200);
  assert.equal(first.data.can_queue, true);
  assert.equal(db.chat.length, 0);
  assert.equal((await call('store', 'import', { ...body, signature: 'stale', queue: false })).status, 409);
  const imported = await call('store', 'import', { ...body, signature: first.data.signature, queue: false });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.imported_count, 1);
  assert.equal(db.chat[0].ai_active, false);
  assert.equal(db.chat[0].is_archived, true);
  assert.equal(db.message[0].timestamp.toISOString(), '2026-11-29T13:05:00.000Z');
  assert.equal((await call('store', 'preview', body)).data.duplicate_count, 1);

  const secondBody = { ...body, phone: '5521999990001' };
  const second = await call('store', 'preview', secondBody);
  assert.equal((await call('store', 'import', { ...secondBody, signature: second.data.signature, queue: true })).data.queued, true);
  assert.equal(db.chat[1].is_archived, false);
  assert.equal(db.chat[1].status, 'interesse em compra');
  assert.ok(db.chat[1].queued_at instanceof Date);
  assert.equal(db.auditLog.filter(entry => entry.action === 'whatsapp_history_import').length, 2);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { install } = require('./helpers/memory-prisma');
install();
const { parseArgs, inspectChat, enqueue } = require('../scripts/recover-unanswered-leads');

const from = '2026-11-29T00:00:00-03:00';
const to = '2026-11-30T00:00:00-03:00';
const argv = ['--company', 'Prime/Samuca', '--instance', 'Presencial', '--from', from, '--to', to];

test('incident audit requires a precise, ended period and defaults to read-only', () => {
  const now = new Date('2026-12-01T23:00:00Z');
  const parsed = parseArgs(argv, now);
  assert.equal(parsed.from.toISOString(), '2026-11-29T03:00:00.000Z');
  assert.equal(parsed.apply, false);
  assert.equal(parsed.includeBotOnly, false);
  assert.equal(parseArgs([...argv, '--include-bot-only', '--apply'], now).includeBotOnly, true);
  assert.throws(() => parseArgs(argv, new Date(from)), /período encerrado/);
  assert.throws(() => parseArgs(argv.slice(2), now), /--company/);
});

const chat = { id: 'chat1', company_id: 'c1', instance_id: 'i1', status: 'iniciada', opportunity_id: 'lead1', remote_jid: '5511999999999@s.whatsapp.net' };
const inbound = { timestamp: new Date('2026-11-29T16:00:00Z') };

test('incident audit distinguishes human replies, bot-only, and already routed chats', async () => {
  let human = true, bot = false;
  const db = { message: { findFirst: async ({ where }) => {
    assert.equal(where.is_note, false);
    assert.deepEqual(where.timestamp, { gte: inbound.timestamp });
    if (where.is_ai === false) {
      assert.equal(where.is_scheduled, false);
      assert.ok(where.chat.OR.some(query => query.opportunity_id === 'lead1'));
      return human ? { id: 'reply' } : null;
    }
    if (where.id?.startsWith) return null;
    assert.deepEqual(where.OR, [{ is_ai: true }, { is_scheduled: true }]);
    return bot ? { id: 'reply' } : null;
  } } };
  assert.deepEqual(await inspectChat(db, chat, inbound, {}), { result: 'resposta_humana', eligible: false });
  human = false;
  assert.equal((await inspectChat(db, { ...chat, is_archived: true }, inbound, {})).eligible, false);
  assert.equal((await inspectChat(db, { ...chat, queued_at: new Date() }, inbound, {})).result, 'ja_atribuida_ou_na_fila');
  assert.deepEqual(await inspectChat(db, chat, inbound, {}), { result: 'sem_resposta', eligible: true });
  bot = true;
  assert.equal((await inspectChat(db, chat, inbound, { includeBotOnly: false })).eligible, false);
  assert.equal((await inspectChat(db, chat, inbound, { includeBotOnly: true })).eligible, true);
});

test('recovery rechecks replies and only queues once under the company lock', async () => {
  const row = { ...chat, ai_active: false };
  let human = true, updates = 0;
  const db = {
    company: { findUnique: async () => ({ is_active: true }) },
    instance: { findFirst: async () => ({ id: 'i1' }) },
    chat: { findFirst: async () => row, update: async ({ data }) => { updates++; Object.assign(row, data); } },
    message: {
      findFirst: async ({ where }) => where.sender === 'client' ? inbound : human ? { id: 'reply' } : null,
      create: async ({ data }) => assert.equal(data.is_note, true),
    },
    auditLog: { create: async ({ data }) => assert.equal(data.action, 'sales_rotation_incident_recovery') },
  };
  const lock = (company, fn) => { assert.equal(company, 'c1'); return fn(db); };
  const options = parseArgs(argv, new Date('2026-12-01T23:00:00Z'));
  const line = { company: { id: 'c1' }, instance: { id: 'i1' } };
  assert.equal(await enqueue(line, options, row.id, lock), false);
  human = false;
  assert.equal(await enqueue(line, options, row.id, lock), true);
  assert.equal(await enqueue(line, options, row.id, lock), false);
  assert.equal(updates, 1);
  assert.equal(row.status, 'interesse em compra');
  assert.equal(row.ai_active, false);
});

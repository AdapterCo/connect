// Por padrão, apenas audita. --apply enfileira para o servidor ativo ofertar ao vendedor.
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 100;
const INTEREST = 'interesse em compra';

function parseArgs(argv, now = new Date()) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply' || arg === '--include-bot-only') options[arg] = true;
    else if (['--company', '--instance', '--from', '--to'].includes(arg) && argv[i + 1] && !argv[i + 1].startsWith('--')) options[arg] = argv[++i];
    else throw new Error('Argumento inválido: ' + arg);
  }
  for (const key of ['--company', '--instance']) if (!options[key]?.trim()) throw new Error('Informe ' + key + ' pelo nome exato ou ID.');
  const dates = ['--from', '--to'].map(key => {
    const value = options[key];
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(value || '')) throw new Error('Informe ' + key + ' com fuso, por exemplo 2026-11-29T00:00:00-03:00.');
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error('Data inválida em ' + key + '.');
    return date;
  });
  const [from, to] = dates;
  if (to <= from || to > now || to - from > MAX_WINDOW_MS) throw new Error('Escolha um período encerrado de até sete dias.');
  return { company: options['--company'].trim(), instance: options['--instance'].trim(), from, to, apply: !!options['--apply'], includeBotOnly: !!options['--include-bot-only'] };
}

function inboundWindow({ from, to }) {
  return { sender: 'client', is_note: false, timestamp: { gte: from, lt: to } };
}

const chatFields = {
  id: true, company_id: true, instance_id: true, client_phone: true, remote_jid: true,
  status: true, is_archived: true, is_blocked: true, assigned_to: true, sales_reply_due_at: true,
  queued_at: true, opportunity_id: true,
};

async function inspectChat(db, chat, inbound, { includeBotOnly }) {
  const { phoneForChat } = require('../src/services/chatIdentityService');
  const phone = phoneForChat(chat);
  const related = [{ id: chat.id }];
  if (chat.opportunity_id) related.push({ opportunity_id: chat.opportunity_id });
  if (phone) related.push({ client_phone: phone });
  const replyFilter = { sender: 'attendant', is_note: false, timestamp: { gte: inbound.timestamp } };
  if (await db.message.findFirst({
    where: { ...replyFilter, id: { not: { startsWith: 'wa-import-' } }, is_ai: false, is_scheduled: false, chat: { company_id: chat.company_id, OR: related } },
    select: { id: true },
  })) return { result: 'resposta_humana', eligible: false };
  if (await db.message.findFirst({
    where: { ...replyFilter, id: { startsWith: 'wa-import-' }, chat: { company_id: chat.company_id, OR: related } },
    select: { id: true },
  })) return { result: 'resposta_importada_origem_indefinida', eligible: false };
  if (chat.is_archived || chat.is_blocked || !['iniciada', INTEREST].includes(chat.status)) return { result: 'fora_do_fluxo', eligible: false };
  if (chat.assigned_to || chat.sales_reply_due_at || chat.queued_at) return { result: 'ja_atribuida_ou_na_fila', eligible: false };
  const bot = await db.message.findFirst({
    where: { ...replyFilter, chat_id: chat.id, OR: [{ is_ai: true }, { is_scheduled: true }] },
    select: { id: true },
  });
  return bot ? { result: 'so_automacao', eligible: includeBotOnly } : { result: 'sem_resposta', eligible: true };
}

async function findStoreLine(db, { company, instance }) {
  const companies = await db.company.findMany({ where: { OR: [{ id: company }, { name: company }] }, select: { id: true, name: true, is_active: true, expires_at: true }, take: 2 });
  if (companies.length !== 1) throw new Error('Empresa não encontrada ou nome ambíguo. Use o ID exato da empresa.');
  const [tenant] = companies;
  const matches = await db.instance.findMany({ where: { company_id: tenant.id, user_id: null, OR: [{ id: instance }, { name: instance }] }, select: { id: true, name: true }, take: 2 });
  if (matches.length !== 1) throw new Error('Linha de loja não encontrada ou nome ambíguo. Use o ID exato da conexão.');
  return { company: tenant, instance: matches[0] };
}

async function audit(db, line, options) {
  const inbound = inboundWindow(options);
  const results = [];
  let after;
  for (;;) {
    const chats = await db.chat.findMany({
      where: { company_id: line.company.id, instance_id: line.instance.id, ...(after ? { id: { gt: after } } : {}), messages: { some: inbound } },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      select: { ...chatFields, messages: { where: inbound, orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], take: 1, select: { timestamp: true } } },
    });
    for (const chat of chats) {
      if (!chat.messages.length) continue;
      const [latest] = chat.messages;
      const outcome = await inspectChat(db, chat, latest, options);
      results.push({ chat: chat.id, received_at: latest.timestamp, ...outcome });
    }
    if (chats.length < BATCH_SIZE) break;
    after = chats.at(-1).id;
  }
  return results.sort((a, b) => a.received_at - b.received_at || a.chat.localeCompare(b.chat));
}

async function enqueue(line, options, chatId, lock) {
  const now = new Date();
  return lock(line.company.id, async tx => {
    const tenant = await tx.company.findUnique({ where: { id: line.company.id }, select: { is_active: true, expires_at: true } });
    if (!require('../src/services/accessService').companyActive(tenant, now)) return false;
    const storeLine = await tx.instance.findFirst({ where: { id: line.instance.id, company_id: line.company.id, user_id: null }, select: { id: true } });
    if (!storeLine) return false;
    const chat = await tx.chat.findFirst({ where: { id: chatId, company_id: line.company.id, instance_id: storeLine.id }, select: chatFields });
    if (!chat) return false;
    const latest = await tx.message.findFirst({
      where: { chat_id: chat.id, ...inboundWindow(options) },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      select: { timestamp: true },
    });
    if (!latest || !(await inspectChat(tx, chat, latest, options)).eligible) return false;
    await tx.chat.update({ where: { id: chat.id }, data: { status: INTEREST, sector: 'sales', claimed_at: null, sales_alerted_at: null, queued_at: now } });
    await tx.message.create({ data: { chat_id: chat.id, sender: 'system', is_note: true, text: 'Lead incluído no rodízio pela recuperação de atendimentos pendentes após indisponibilidade.' } });
    await tx.auditLog.create({ data: {
      company_id: line.company.id, action: 'sales_rotation_incident_recovery', entity: 'chat', entity_id: chat.id,
      details: JSON.stringify({ instance_id: line.instance.id, last_inbound: latest.timestamp }),
    } });
    return true;
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { prisma } = require('../src/config/database');
  try {
    const line = await findStoreLine(prisma, options);
    const rows = await audit(prisma, line, options);
    const targets = rows.filter(row => row.eligible);
    console.log(`${line.company.name} / ${line.instance.name} — ${options.from.toISOString()} a ${options.to.toISOString()}`);
    console.table(rows.map(({ chat, received_at, result, eligible }) => ({ chat, recebido_utc: received_at.toISOString(), situacao: result, elegivel: eligible })));
    console.log(`${rows.length} conversa(s) encontradas. ${targets.length} elegível(is) para o rodízio.`);
    if (!options.apply) { console.log('Simulação: nenhuma alteração.'); return; }
    const { withCompanyLock } = require('../src/services/salesRotationService');
    let queued = 0;
    for (const target of targets) {
      if (await enqueue(line, options, target.chat, withCompanyLock)) queued++;
    }
    console.log(`${queued} conversa(s) colocadas na fila. ${targets.length - queued} deixadas como estão após revalidação.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch(error => { console.error('Falhou:', error.message); process.exitCode = 1; });
module.exports = { parseArgs, inboundWindow, inspectChat, findStoreLine, audit, enqueue };

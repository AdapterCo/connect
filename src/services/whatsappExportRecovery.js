const { createHash } = require('crypto');
const { prisma } = require('../config/database');
const { companyActive } = require('./accessService');
const { createChatId } = require('../models/Chat');
const { INTEREST, withCompanyLock } = require('./salesRotationService');

const MAX_TEXT = 200_000;
const LIMIT = 500;
const MINUTE = 60_000;
const BRAZIL_OFFSET = 3 * 60 * MINUTE;
const IMPORT_PREFIX = 'wa-import-';
const SHA = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const lineHeader = /^\[?(\d{1,2})[/.](\d{1,2})[/.](\d{2}|\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?(?:\]\s*|\s+-\s+)(.+)$/i;

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function calendarDate(year, month, day, hour = 0, minute = 0, second = 0) {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (year < 2000 || year > 2100 || date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month ||
      date.getUTCDate() !== day || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) {
    fail('A exportação ou o período contém uma data inválida.');
  }
  return new Date(date.getTime() + BRAZIL_OFFSET);
}

function parseExport(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT || text.includes('\0')) fail('Use um TXT exportado pelo WhatsApp de até 200 mil caracteres.');
  const entries = [];
  let current;
  let system = 0;
  for (const raw of text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').split(/\r?\n/)) {
    const header = lineHeader.exec(raw);
    if (!header) {
      if (current) current.text += '\n' + raw;
      continue;
    }
    const [, day, month, suppliedYear, hours, minutes, seconds, period, body] = header;
    const author = /^([^:\n]{1,120}):\s?(.*)$/.exec(body);
    if (!author) {
      if (/\b(?:criou (?:este|o) grupo|created (?:this|the) group|adicionou voce ao grupo)\b/i.test(body)) fail('Importe uma conversa individual, não um grupo.');
      current = undefined;
      system++;
      continue;
    }
    let hour = Number(hours);
    if (period) {
      if (hour < 1 || hour > 12) fail('Horário inválido na exportação.');
      hour = hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0);
    }
    const year = Number(suppliedYear) + (suppliedYear.length === 2 ? 2000 : 0);
    current = {
      author: author[1].trim(),
      timestamp: calendarDate(year, Number(month), Number(day), hour, Number(minutes), Number(seconds || 0)),
      text: author[2],
    };
    entries.push(current);
  }
  if (!entries.length) fail('Formato não reconhecido. Exporte uma conversa individual do WhatsApp sem mídia, com datas no formato dia/mês/ano.');
  const participants = [...new Set(entries.map(entry => entry.author))];
  if (participants.length > 2) fail('Importe uma conversa individual com até dois participantes.');
  return { participants, entries, system };
}

function dayBoundary(value) {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
  if (!date) fail('Informe o início e o fim do período.');
  return calendarDate(...date.slice(1).map(Number));
}

function selection(parsed, input, now = new Date()) {
  if (!parsed.participants.includes(input.customer)) fail('Selecione o participante que é o cliente.');
  const phone = String(input.phone || '').replace(/\D/g, '');
  if (!/^\+?[\d\s()-]+$/.test(input.phone || '') || !/^55\d{10,11}$/.test(phone)) fail('Informe o WhatsApp do cliente com 55, DDD e número.');
  const authorDigits = input.customer.replace(/\D/g, '');
  if (/^\+?[\d\s()-]+$/.test(input.customer) && /^\d{10,15}$/.test(authorDigits) &&
      ![phone, phone.slice(2)].includes(authorDigits)) fail('O número informado não corresponde ao participante selecionado.');
  const from = dayBoundary(input.from);
  const until = new Date(dayBoundary(input.to).getTime() + 86_400_000);
  if (from >= until || from > now || until - from > 7 * 86_400_000) fail('Escolha até sete dias, com início que já tenha ocorrido.');
  let skipped = 0;
  const messages = [];
  for (const entry of parsed.entries) {
    if (entry.timestamp < from || entry.timestamp >= until || entry.timestamp > now) continue;
    const text = entry.text.trim();
    if (!text || /^(?:<?m[ií]dia oculta>?|<?media omitted>?|<attached:.*>|<anexado:.*>|(?:imagem|vídeo|áudio|figurinha|documento) ocult(?:ad)?[oa]|(?:(?:esta )?mensagem (?:foi )?apagada|you deleted this message|this message was deleted))\.?$/i.test(text)) { skipped++; continue; }
    if (text.length > 8_000) fail('Há uma mensagem extensa demais. Selecione um período menor ou ajuste a exportação.');
    messages.push({ sender: entry.author === input.customer ? 'client' : 'attendant', timestamp: entry.timestamp, text });
  }
  if (messages.length > LIMIT) fail('O período selecionado tem mais de 500 mensagens. Reduza o intervalo.');
  if (!messages.some(item => item.sender === 'client')) fail('Nenhuma mensagem de texto do cliente encontrada nesse período.');
  messages.sort((a, b) => a.timestamp - b.timestamp);
  const latestCustomer = messages.findLast(message => message.sender === 'client').timestamp;
  const exportReply = parsed.entries.some(entry => entry.author !== input.customer && entry.timestamp <= now &&
    minute(entry.timestamp) >= minute(latestCustomer) && entry.text.trim());
  return { phone, customer: input.customer, from, until, messages, skipped, latestCustomer, exportReply };
}

const minute = date => Math.floor(date.getTime() / MINUTE);
const keyOf = message => JSON.stringify([message.sender, minute(message.timestamp), message.text.trim()]);

function planMessages(chatId, messages, existing) {
  const counts = new Map();
  for (const message of existing) {
    const key = keyOf(message);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const handled = new Map();
  return messages.flatMap(message => {
    const key = keyOf(message);
    const serial = (handled.get(key) || 0) + 1;
    handled.set(key, serial);
    return serial <= (counts.get(key) || 0) ? [] : [{ ...message, chat_id: chatId, id: IMPORT_PREFIX + SHA([chatId, key, serial]) }];
  });
}

async function plan(db, companyId, instanceId, selected, now = new Date()) {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { is_active: true, expires_at: true } });
  if (!companyActive(company, now)) fail('Empresa inativa.', 403);
  const line = await db.instance.findFirst({ where: { id: instanceId, company_id: companyId, user_id: null }, select: { id: true, phone: true } });
  if (!line) fail('Linha da loja não encontrada.', 404);
  const phoneForms = [selected.phone, selected.phone.slice(2)];
  if (phoneForms.includes(String(line.phone || '').replace(/\D/g, '')) ||
      await db.user.findFirst({ where: { company_id: companyId, phone: { in: phoneForms } }, select: { id: true } })) fail('Use um contato de cliente, fora da equipe.');
  const jid = selected.phone + '@s.whatsapp.net';
  const matches = await db.chat.findMany({
    where: { company_id: companyId, instance_id: line.id, OR: [{ remote_jid: jid }, { id: jid }, { client_phone: { in: phoneForms } }] },
    take: 2,
    select: { id: true, status: true, is_archived: true, is_blocked: true, assigned_to: true, queued_at: true, sales_reply_due_at: true, opportunity_id: true, client_phone: true },
  });
  if (matches.length > 1) fail('Existe mais de uma conversa para esse contato na linha. Revise os cadastros antes de importar.', 409);
  const [chat] = matches;
  if (chat?.is_blocked) fail('A conversa está bloqueada. Revise-a antes de importar.', 409);
  const chatId = chat?.id || createChatId(companyId, line.id, jid);
  const existing = chat ? await db.message.findMany({
    where: { chat_id: chatId, sender: { in: ['client', 'attendant'] }, is_note: false, timestamp: { gte: selected.from, lt: selected.until } },
    select: { sender: true, timestamp: true, text: true }, take: 5_001,
  }) : [];
  if (existing.length > 5_000) fail('Há muitas mensagens no CRM nesse período. Reduza o intervalo.', 409);
  const missing = planMessages(chatId, selected.messages, existing);
  const related = [{ id: chatId }, { client_phone: { in: phoneForms } }];
  if (chat?.opportunity_id) related.push({ opportunity_id: chat.opportunity_id });
  const replyInCrm = await db.message.findFirst({
    where: {
      sender: 'attendant', is_note: false, is_ai: false, is_scheduled: false,
      timestamp: { gte: new Date(minute(selected.latestCustomer) * MINUTE) },
      chat: { company_id: companyId, OR: related },
    },
    select: { id: true },
  });
  const free = !chat || (!chat.is_archived && !chat.assigned_to && !chat.queued_at && !chat.sales_reply_due_at && ['iniciada', INTEREST].includes(chat.status));
  const pending = !selected.exportReply && !replyInCrm;
  const canQueue = !!(missing.length && free && pending);
  const signature = SHA([companyId, line.id, selected.phone, selected.customer, selected.from, selected.until, missing.map(message => message.id), canQueue, pending]);
  return { chat, chatId, jid, missing, canQueue, pending, signature };
}

function summary(result, selected) {
  return {
    total: selected.messages.length, new_count: result.missing.length, duplicate_count: selected.messages.length - result.missing.length,
    ignored_count: selected.skipped, existing_chat: !!result.chat, pending: result.pending, can_queue: result.canQueue,
    preview: result.missing.slice(-10).map(({ sender, timestamp, text }) => ({ sender, timestamp, text: text.slice(0, 300) })),
    signature: result.signature,
  };
}

async function preview(companyId, instanceId, input) {
  const parsed = parseExport(input.text);
  if (!input.customer) {
    if (!await prisma.instance.findFirst({ where: { id: instanceId, company_id: companyId, user_id: null }, select: { id: true } })) fail('Linha da loja não encontrada.', 404);
    return { participants: parsed.participants };
  }
  const selected = selection(parsed, input);
  return summary(await plan(prisma, companyId, instanceId, selected), selected);
}

async function apply(companyId, instanceId, actor, input) {
  const selected = selection(parseExport(input.text), input);
  if (typeof input.signature !== 'string' || typeof input.queue !== 'boolean') fail('Confirme a prévia antes de importar.');
  return withCompanyLock(companyId, async tx => {
    const result = await plan(tx, companyId, instanceId, selected);
    if (result.signature !== input.signature || (input.queue && !result.canQueue)) fail('O atendimento mudou desde a prévia. Consulte novamente.', 409);
    if (!result.missing.length) return { imported_count: 0, queued: false, chat_id: result.chatId };
    const queue = input.queue ? { status: INTEREST, sector: 'sales', queued_at: new Date() } : {};
    if (!result.chat) {
      await tx.chat.create({ data: {
        id: result.chatId, company_id: companyId, instance_id: instanceId, remote_jid: result.jid,
        client_name: selected.customer, client_phone: selected.phone, tags: [], ai_active: false, is_archived: !input.queue, ...queue,
      } });
    } else if (input.queue) {
      await tx.chat.update({ where: { id: result.chatId }, data: { ...queue, claimed_at: null, sales_alerted_at: null } });
    }
    await tx.message.createMany({ data: result.missing });
    await tx.auditLog.create({ data: {
      company_id: companyId, user_id: actor.id, user_name: actor.name || actor.username,
      action: 'whatsapp_history_import', entity: 'chat', entity_id: result.chatId,
      details: JSON.stringify({ instance_id: instanceId, from: selected.from, until: selected.until, messages: result.missing.length, queued: input.queue }),
    } });
    return { imported_count: result.missing.length, queued: input.queue, chat_id: result.chatId };
  });
}

module.exports = { parseExport, selection, planMessages, preview, apply };

// Agenda uma mensagem de retomada para os clientes que receberam o aviso de erro
// da IA ("Desculpe, tivemos um erro no nosso sistema...") desde uma data. Quem
// envia e o agendador do proprio app, pela conexao ja aberta, com intervalo entre
// as mensagens para nao arriscar bloqueio do numero. A mensagem entra no historico
// da conversa, entao a IA segue o atendimento a partir da resposta do cliente.
//
// Por padrao so LISTA. Para agendar, informe a empresa e use --apply:
//   node scripts/followup-after-outage.js --since 2026-11-21
//   node scripts/followup-after-outage.js --since 2026-11-21 --company <id> --apply
// Opcional: --start 2026-12-14T09:00 (horario de Brasilia). Sem --start, comeca
// agora se for seg-sab entre 8h e 10h; senao, no proximo seg-sab as 9h.
const DEFAULT_TEXT = 'Bom dia! Nossa equipe de vendas já te atendeu?';
const AI_FAILURE_TEXT = 'Desculpe, tivemos um erro no nosso sistema.';
const MIN_GAP_MS = 30000;
const MAX_GAP_MS = 60000;
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000; // Brasilia = UTC-3 (sem horario de verao)

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseArgs(argv) {
  const since = argValue(argv, '--since');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since || '')) throw new Error('Informe --since AAAA-MM-DD');
  const start = argValue(argv, '--start');
  if (start !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) throw new Error('Use --start AAAA-MM-DDTHH:MM (horario de Brasilia)');
  return {
    since: new Date(`${since}T03:00:00.000Z`),
    start: start ? new Date(new Date(`${start}:00.000Z`).getTime() + BRT_OFFSET_MS) : null,
    company: argValue(argv, '--company') || null,
    apply: argv.includes('--apply'),
  };
}

// Primeiro horario de envio: agora (seg-sab entre 8h e 10h) ou o proximo seg-sab as 9h,
// para o "Bom dia" chegar de manha e a equipe estar na loja quando o cliente responder.
function firstSendTime(now = new Date()) {
  const brt = new Date(now.getTime() - BRT_OFFSET_MS);
  const weekday = brt.getUTCDay();
  if (weekday !== 0 && brt.getUTCHours() >= 8 && brt.getUTCHours() < 10) return now;
  const next = new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate(), 9) + BRT_OFFSET_MS);
  if (weekday !== 0 && brt.getUTCHours() < 8) return next;
  do next.setUTCDate(next.getUTCDate() + 1);
  while (new Date(next.getTime() - BRT_OFFSET_MS).getUTCDay() === 0);
  return next;
}

function schedule(count, start, random = Math.random) {
  const times = [];
  let at = start.getTime();
  for (let i = 0; i < count; i++) {
    times.push(new Date(at));
    at += MIN_GAP_MS + Math.round(random() * (MAX_GAP_MS - MIN_GAP_MS));
  }
  return times;
}

function candidateWhere(since, company) {
  return {
    ...(company ? { company_id: company } : {}),
    ai_active: true, is_blocked: false, is_archived: false, status: { not: 'finalizada' },
    instance: { user_id: null },
    messages: { some: { sender: 'attendant', is_ai: true, text: { startsWith: AI_FAILURE_TEXT }, timestamp: { gte: since } } },
  };
}

const brtLabel = date => new Date(date.getTime() - BRT_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') + ' (Brasilia)';

async function main() {
  const { since, start, company, apply } = parseArgs(process.argv.slice(2));
  const { prisma } = require('../src/config/database');
  try {
    const found = await prisma.chat.findMany({
      where: candidateWhere(since, company),
      select: { id: true, company_id: true, client_name: true, company: { select: { name: true } } },
      orderBy: { updated_at: 'asc' },
    });
    // Idempotente: quem ja tem esta retomada agendada ou enviada fica de fora.
    const already = new Set((await prisma.scheduledMessage.findMany({
      where: { chat_id: { in: found.map(chat => chat.id) }, text: DEFAULT_TEXT, status: { not: 'failed' } },
      select: { chat_id: true },
    })).map(item => item.chat_id));
    const chats = found.filter(chat => !already.has(chat.id));
    const answered = new Set((await prisma.message.findMany({
      where: { chat_id: { in: chats.map(chat => chat.id) }, sender: 'attendant', is_ai: false, is_note: false, timestamp: { gte: since } },
      select: { chat_id: true }, distinct: ['chat_id'],
    })).map(item => item.chat_id));

    const companies = new Map();
    for (const chat of chats) {
      const entry = companies.get(chat.company_id) || { name: chat.company?.name || chat.company_id, total: 0, answered: 0 };
      entry.total++;
      if (answered.has(chat.id)) entry.answered++;
      companies.set(chat.company_id, entry);
    }
    console.log(`Clientes que receberam o aviso de erro da IA desde ${since.toISOString().slice(0, 10)} e ainda nao tem esta retomada (${already.size} ja agendado(s) ficaram de fora):`);
    for (const [id, entry] of companies) console.log(`  - ${entry.name} [--company ${id}]: ${entry.total} cliente(s); ${entry.answered} ja tiveram alguma resposta da equipe, ${entry.total - entry.answered} nunca tiveram.`);
    if (!chats.length) { console.log('Nada a agendar.'); return; }

    const first = start || firstSendTime();
    const times = schedule(chats.length, first);
    console.log(`\nMensagem: "${DEFAULT_TEXT}"`);
    console.log(`Envio: de ${brtLabel(times[0])} ate ~${brtLabel(times[times.length - 1])}, uma a cada 30-60s.`);
    if (!apply) { console.log('\nNada foi agendado. Para agendar, rode de novo com --company <id> --apply.'); return; }
    if (!company) throw new Error('Informe --company <id> para agendar (o banco atende mais de uma empresa).');

    await prisma.scheduledMessage.createMany({ data: chats.map((chat, i) => ({
      chat_id: chat.id, client_name: chat.client_name, text: DEFAULT_TEXT, scheduledTime: times[i],
      next_attempt_at: times[i], created_by: 'retomada-pos-queda', company_id: chat.company_id,
    })) });
    console.log(`\n${chats.length} mensagem(ns) agendada(s). Acompanhe em Agendamentos no painel.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch(error => { console.error('Falhou:', error.message); process.exit(1); });

module.exports = { DEFAULT_TEXT, parseArgs, firstSendTime, schedule, candidateWhere };

const { prisma } = require('../config/database');

// Avisa admin e supervisor quando um numero de WhatsApp cai e nao volta sozinho.
// Queda passageira (reconexao em ate GRACE_MS) nao gera aviso; logout avisa na hora.
const GRACE_MS = 5 * 60 * 1000;
const pending = new Map();
const alerted = new Set();

async function notifyManagers(instanceId, companyId, text) {
  const { normalizeDigits } = require('./leadNotificationService');
  const whatsapp = require('./whatsappService');
  const managers = await prisma.user.findMany({ where: { company_id: companyId, role: { in: ['admin', 'supervisor'] } }, select: { id: true, phone: true } });
  await require('../models/Log').add(text, companyId).catch(() => {});
  for (const manager of managers) {
    require('./pushService').send(manager.id, companyId, text, `whatsapp-down-${instanceId}`).catch(() => {});
  }
  // Envia por outro numero da empresa que esteja conectado, de preferencia o da loja.
  const connections = whatsapp.getActiveConnections();
  const open = Object.keys(connections).filter(id => id !== instanceId && connections[id]?.connectionStatus === 'open' && connections[id]?.companyId === companyId);
  if (!open.length) return;
  const stores = new Set((await prisma.instance.findMany({ where: { id: { in: open }, user_id: null }, select: { id: true } })).map(inst => inst.id));
  const sender = open.find(id => stores.has(id)) || open[0];
  for (const phone of new Set(managers.map(manager => normalizeDigits(manager.phone)).filter(Boolean))) {
    await whatsapp.sendMessage(sender, `${phone}@s.whatsapp.net`, { text }).catch(error => console.error('[Connection alert]', error.code || error.name));
  }
}

async function alertNow(instanceId, companyId, reason) {
  pending.delete(instanceId);
  const connection = require('./whatsappService').getActiveConnections()[instanceId];
  if (reason !== 'logout' && connection?.connectionStatus === 'open') return;
  const inst = await prisma.instance.findFirst({ where: { id: instanceId, company_id: companyId }, select: { name: true } });
  if (!inst) return;
  alerted.add(instanceId);
  const text = reason === 'logout'
    ? `⚠️ O WhatsApp "${inst.name}" foi desconectado (sessão encerrada no celular). Os clientes desse número estão sem resposta. Entre em Conexões WhatsApp e leia o QR Code de novo.`
    : `⚠️ O WhatsApp "${inst.name}" está fora do ar há mais de 5 minutos e não voltou sozinho. Os clientes desse número podem estar sem resposta. Confira em Conexões WhatsApp.`;
  await notifyManagers(instanceId, companyId, text);
}

function lost(instanceId, companyId, reason = 'drop') {
  if (alerted.has(instanceId) || (pending.has(instanceId) && reason !== 'logout')) return;
  clearTimeout(pending.get(instanceId));
  const run = () => alertNow(instanceId, companyId, reason).catch(error => console.error('[Connection alert]', error.code || error.name));
  if (reason === 'logout') { pending.delete(instanceId); run(); return; }
  const timer = setTimeout(run, GRACE_MS);
  timer.unref?.();
  pending.set(instanceId, timer);
}

function restored(instanceId, companyId) {
  clearTimeout(pending.get(instanceId));
  pending.delete(instanceId);
  if (!alerted.delete(instanceId)) return;
  prisma.instance.findFirst({ where: { id: instanceId, company_id: companyId }, select: { name: true } })
    .then(inst => inst && require('../models/Log').add(`✅ O WhatsApp "${inst.name}" voltou a funcionar.`, companyId))
    .catch(() => {});
}

// Desconexao feita pela equipe (botao, exclusao) nao e queda: nao avisa.
function cancel(instanceId) {
  clearTimeout(pending.get(instanceId));
  pending.delete(instanceId);
  alerted.delete(instanceId);
}

module.exports = { GRACE_MS, lost, restored, cancel, alertNow, _pending: pending, _alerted: alerted };

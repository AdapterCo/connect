const { prisma } = require('../config/database');
const { companyActive } = require('./accessService');
const { mediaPath } = require('../utils/media');
const stableMessageId = require('../utils/whatsappMessageId');
const uncertainMessage = 'Confirmação indisponível. Verifique no WhatsApp antes de agendar novamente.';
async function checkScheduledMessages() {
  const now = new Date();
  const stale = { lt: new Date(now - 5 * 60000) };
  await prisma.scheduledMessage.updateMany({ where: { status: 'processing', locked_at: stale }, data: { status: 'pending', locked_at: null } });
  await prisma.scheduledMessage.updateMany({ where: { status: 'dispatching', locked_at: stale }, data: { status: 'uncertain', locked_at: null, last_error: uncertainMessage } });
  const pending = await prisma.scheduledMessage.findMany({ where: { status: 'pending', scheduledTime: { lte: now }, next_attempt_at: { lte: now } }, take: 50, orderBy: { scheduledTime: 'asc' } });
  for (const sch of pending) {
    const claimed = await prisma.scheduledMessage.updateMany({ where: { id: sch.id, status: 'pending' }, data: { status: 'processing', locked_at: now, attempts: { increment: 1 } } });
    if (!claimed.count) continue;
    let dispatchStarted = false;
    try {
      const company = await prisma.company.findUnique({ where: { id: sch.company_id } });
      const chat = await prisma.chat.findFirst({ where: { id: sch.chat_id, company_id: sch.company_id } });
      if (!chat || chat.is_blocked || chat.is_archived) throw Object.assign(new Error('Conversa indisponivel.'), { terminal: true });
      if (!companyActive(company)) throw new Error('Empresa inativa.');
      const content = sch.media_url ? { [sch.media_type]: { url: mediaPath(sch.media_url) }, ...(sch.media_type === 'audio' ? { mimetype: 'audio/mp4', ptt: true } : sch.media_type === 'document' ? { fileName: sch.file_name || 'Arquivo' } : { caption: sch.text || undefined }) } : { text: sch.text };
      const whatsapp = require('./whatsappService');
      const messageId = stableMessageId('scheduled', sch.company_id, sch.id);
      const result = await whatsapp.sendMessage(chat.instance_id, require('../models/Chat').getRemoteJid(chat), content, {
        messageId,
        beforeDispatch: async () => {
          const dispatch = await prisma.scheduledMessage.updateMany({
            where: { id: sch.id, status: 'processing', locked_at: now },
            data: { status: 'dispatching', locked_at: new Date() },
          });
          if (!dispatch.count) throw new Error('Reserva do agendamento expirada.');
          dispatchStarted = true;
        },
      });
      if (!result) throw new Error('WhatsApp desconectado.');
      await prisma.$transaction(async tx => {
        await tx.scheduledMessage.update({ where: { id: sch.id }, data: { status: 'sent', sent_at: new Date(), locked_at: null, last_error: null } });
        await tx.message.create({ data: { id: 'scheduled-' + sch.id, chat_id: chat.id, sender: 'attendant', text: sch.text || '', is_scheduled: true, media_url: sch.media_url, media_type: sch.media_type, file_name: sch.file_name } });
      });
      try {
        require('../config/socket').emitToCompany(sch.company_id, 'chat_updated', await require('../models/Chat').findById(chat.id, sch.company_id));
      } catch (error) { console.error('[Scheduler notification]', error.code || error.name); }
    } catch (error) {
      if (dispatchStarted) {
        await prisma.scheduledMessage.updateMany({ where: { id: sch.id, status: 'dispatching' }, data: { status: 'uncertain', locked_at: null, last_error: uncertainMessage } });
        continue;
      }
      const attempts = (sch.attempts || 0) + 1;
      const failed = error.terminal || attempts >= 10;
      await prisma.scheduledMessage.updateMany({
        where: { id: sch.id, status: 'processing', locked_at: now },
        data: { status: failed ? 'failed' : 'pending', locked_at: null, last_error: error.terminal ? 'Conversa indisponivel.' : failed ? 'Limite de tentativas excedido.' : 'Envio indisponível. Nova tentativa programada.', next_attempt_at: new Date(Date.now() + Math.min(3600000, 30000 * 2 ** attempts)) }
      });
    }
  }
}
module.exports = { checkScheduledMessages };

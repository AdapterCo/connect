let baileysModulePromise = null;

async function getBaileys() {
  if (!baileysModulePromise) {
    baileysModulePromise = import('@whiskeysockets/baileys');
  }

  return baileysModulePromise;
}

const QRCode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');

const { prisma } = require('../config/database');
const { UPLOAD_DIR } = require('../config/index');
const { emitToCompany } = require('../config/socket');
const Log = require('../models/Log');
const Chat = require('../models/Chat');
const Instance = require('../models/Instance');
const Metrics = require('../models/Metrics');
const aiService = require('./aiService');
const attendanceCatalog = require('./attendanceCatalogService');
const aiCreditCooldown = require('./aiCreditCooldown');
const flowService = require('./flowService');
const { decrypt } = require('../utils/crypto');
const stableMessageId = require('../utils/whatsappMessageId');

const activeConnections = {};
const recentServerSentIds = new Set();
const acknowledgedSends = new Map();

function registerSentMessageId(id) {
  if (!id) return;
  recentServerSentIds.add(id);
  setTimeout(() => {
    recentServerSentIds.delete(id);
  }, 120000).unref();
}

async function sendMessage(instanceId, jid, content, { messageId: requestedId, beforeDispatch } = {}) {
  const cacheKey = requestedId && JSON.stringify([instanceId, requestedId]);
  if (!cacheKey) return dispatchMessage(instanceId, jid, content, undefined, beforeDispatch);
  if (acknowledgedSends.has(cacheKey)) return acknowledgedSends.get(cacheKey).operation;

  const operation = dispatchMessage(instanceId, jid, content, requestedId, beforeDispatch);
  const entry = { operation, acknowledged: false };
  acknowledgedSends.set(cacheKey, entry);
  try {
    const result = await operation;
    if (!result?.key?.id) acknowledgedSends.delete(cacheKey);
    else {
      entry.acknowledged = true;
      if (acknowledgedSends.size > 2000) {
        for (const [key, send] of acknowledgedSends) {
          if (send.acknowledged) { acknowledgedSends.delete(key); break; }
        }
      }
      setTimeout(() => {
        if (acknowledgedSends.get(cacheKey) === entry) acknowledgedSends.delete(cacheKey);
      }, 10 * 60 * 1000).unref();
    }
    return result;
  } catch (error) {
    acknowledgedSends.delete(cacheKey);
    throw error;
  }
}

async function dispatchMessage(instanceId, jid, content, requestedId, beforeDispatch) {
  const conn = activeConnections[instanceId];

  if (
    !conn ||
    conn.connectionStatus !== 'open' ||
    !conn.sock
  ) {
    throw new Error('WhatsApp desconectado.');
  }

  const messageId = requestedId || (await getBaileys()).generateMessageIDV2(conn.sock.user?.id);
  if (beforeDispatch) await beforeDispatch();
  // Register before sending: the echo can arrive before sendMessage resolves.
  registerSentMessageId(messageId);
  if (content.text) require('./whatsappRetryService').remember(conn, messageId, { conversation: content.text });
  const result = await conn.sock.sendMessage(jid, content, { messageId });
  if (result?.key?.id) {
    require('./whatsappRetryService').remember(conn, result.key.id, result.message);
    registerSentMessageId(result.key.id);
  }
  return result;
}


function getActiveConnections() {
  return activeConnections;
}


/**
 * Inicia uma instância do WhatsApp.
 */
const startingInstances = new Map();
const lifecycle = require('./whatsappLifecycleService').createLifecycle();
async function startWhatsAppInstance(instanceId, companyId) {
  const pending = startingInstances.get(instanceId);
  if (pending && lifecycle.current(instanceId, pending.lifecycleToken)) return pending;
  const existing = activeConnections[instanceId];
  if (existing && !existing.stopped && ['connecting', 'qr', 'open'].includes(existing.connectionStatus)) return;
  const token = lifecycle.renew(instanceId);
  const task = lifecycle.run(instanceId, () => lifecycle.current(instanceId, token) && startInstance(instanceId, companyId, token));
  task.lifecycleToken = token;
  startingInstances.set(instanceId, task);
  try { return await task; } finally { if (startingInstances.get(instanceId) === task) startingInstances.delete(instanceId); }
}
async function startInstance(instanceId, companyId, token) {
  await require('./accessService').assertCompanyActive(companyId);
  if (!lifecycle.current(instanceId, token)) return;
  /*
   * Baileys 7 é ESM.
   *
   * Como o AdapterConnect continua CommonJS,
   * carregamos a biblioteca usando import() dinâmico.
   */
  const baileys = await getBaileys();

  const makeWASocket = baileys.default;

  const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage
  } = baileys;


  /*
   * Impede dois sockets simultâneos para a mesma instância.
   */
  const existing = activeConnections[instanceId];

  if (
    existing && !existing.stopped &&
    ['connecting', 'qr', 'open'].includes(existing.connectionStatus)
  ) {
    return;
  }


  /*
   * Cancela timer de reconexão antigo.
   */
  if (existing?.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    existing.reconnectTimer = null;
  }


  /*
   * Diretório persistente das credenciais.
   */
  const authFolder = sessionFolder(instanceId);
  if (existing?.authFence) await existing.authFence.close();
  if (!lifecycle.current(instanceId, token)) return;


  /*
   * O useMultiFileAuthState da versão atual do Baileys
   * gerencia as credenciais e chaves Signal.
   */
  const {
    state,
    saveCreds
  } = await useMultiFileAuthState(authFolder);


  if (!lifecycle.current(instanceId, token)) return;
  const connectionState = { phoneAliases: existing?.phoneAliases || new Map(), sentMessages: existing?.sentMessages || new Map(), reconnectAttempts: existing?.reconnectAttempts || 0 };
  activeConnections[instanceId] = connectionState;
  const isCurrent = () => lifecycle.current(instanceId, token) && activeConnections[instanceId] === connectionState && !connectionState.stopped;
  const authFence = require('./whatsappLifecycleService').writeFence(isCurrent);
  connectionState.authFence = authFence;
  const originalSet = state.keys.set.bind(state.keys);
  state.keys.set = data => authFence.write(() => originalSet(data));

  connectionState.connectionStatus = 'connecting';
  connectionState.qrCodeImage = null;
  connectionState.connectedPhone = null;
  connectionState.companyId = companyId;
  connectionState.reconnectTimer = null;


  emitToCompany(
    companyId,
    'whatsapp_status_updated',
    {
      instanceId,
      status: 'connecting',
      qr: null,
      phone: null
    }
  );


  try {
    /*
     * Busca versão atual do protocolo WhatsApp.
     */
    const { version } = await fetchLatestBaileysVersion({ timeout: 8000 });
    if (!isCurrent()) return;


    /*
     * Cria socket.
     */
    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      // O app nao usa o historico antigo; pedir o historico completo ao parear
      // baixava e descompactava anos de conversa na RAM. Recentes/LID seguem ativos.
      syncFullHistory: false,
      logger: pino({
        level: ['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace'].includes(process.env.WHATSAPP_LOG_LEVEL)
          ? process.env.WHATSAPP_LOG_LEVEL
          : 'silent'
      }),
      getMessage: async (key) => {
        if (!key?.id) return undefined;
        const cached = require('./whatsappRetryService').get(connectionState, key.id);
        if (cached) return cached;
        try {
          const stored = await prisma.message.findFirst({
            where: { id: key.id, chat: { company_id: companyId, instance_id: instanceId } }
          });
          if (stored?.text) {
            return { conversation: stored.text };
          }
        } catch {
        }
        return undefined;
      }
    });


    /*
     * Guarda o socket atual da instância.
     */
    connectionState.sock = sock;
    // Publish transport loss immediately; connection.update still handles cleanup/retry.
    sock.ws.on('close', () => {
      if (!isCurrent() || connectionState.sock !== sock) return;
      connectionState.connectionStatus = 'disconnected';
      connectionState.connectedPhone = null;
      connectionState.qrCodeImage = null;
      emitToCompany(companyId, 'whatsapp_status_updated', {
        instanceId, status: 'disconnected', phone: null, qr: null
      });
    });
    connectionState.phoneAliases = connectionState.phoneAliases || new Map();
    const rememberPhone = async (lid, jid) => {
      if (!isCurrent() || connectionState.sock !== sock) return;
      const phone = require('./chatIdentityService').identity(lid, jid).phone;
      if (!lid?.endsWith('@lid') || !phone || !/^\d{8,15}$/.test(phone)) return;
      connectionState.phoneAliases.set(lid, `${phone}@s.whatsapp.net`);
      const corrected = await prisma.chat.findMany({ where: { company_id: companyId, instance_id: instanceId, remote_jid: lid, client_phone: { not: phone } } });
      for (const chat of corrected) {
        const updated = await prisma.chat.update({ where: { id: chat.id }, data: { client_phone: phone } });
        // Lead ja aceito recebe o telefone recem-identificado; antes do aceite nada e enviado.
        if (updated.assigned_to && ['encaminhados', 'em atendimento'].includes(updated.status)) {
          await require('./leadNotificationService').sendLeadDetails(updated, updated.assigned_to, { title: '📱 *Telefone do cliente identificado*' });
        }
      }
    };
    const rememberContact = contact => rememberPhone(contact.lid || (contact.id?.endsWith('@lid') ? contact.id : null), contact.jid || (contact.id?.endsWith('@s.whatsapp.net') ? contact.id : null));
    sock.ev.on('chats.phoneNumberShare', contact => { rememberPhone(contact.lid, contact.jid).catch(error => console.error('[Contact identity]', error.code || error.name)); });
    for (const event of ['contacts.upsert', 'contacts.update']) sock.ev.on(event, contacts => {
      Promise.all(contacts.map(rememberContact)).catch(error => console.error('[Contact identity]', error.code || error.name));
    });


    /*
     * Salva alterações das credenciais.
     */
    sock.ev.on(
      'creds.update',
      () => { authFence.write(saveCreds).catch(error => console.error(`[WhatsApp:${instanceId}] Credential write failed:`, error.code || error.name)); }
    );


    /*
     * EVENTOS DE CONEXÃO
     */
    sock.ev.on(
      'connection.update',
      update => {
        const handleUpdate = async () => {
        if (!isCurrent() || connectionState.sock !== sock) return;
        const {
          connection,
          lastDisconnect,
          qr
        } = update;


        /*
         * QR CODE
         */
        if (qr) {
          try {
            /*
             * Ignora QR emitido por socket antigo.
             */
            if (
              activeConnections[instanceId]?.sock !== sock
            ) {
              return;
            }


            const qrImage =
              await QRCode.toDataURL(qr);


            activeConnections[instanceId].qrCodeImage =
              qrImage;

            activeConnections[instanceId].connectionStatus =
              'qr';


            emitToCompany(
              companyId,
              'whatsapp_status_updated',
              {
                instanceId,
                status: 'qr',
                qr: qrImage,
                phone: null
              }
            );

          } catch (err) {
            console.error(err);
          }
        }


        /*
         * CONEXÃO FECHADA
         */
        if (connection === 'close') {
          /*
           * Se outro socket já substituiu este,
           * ignoramos eventos tardios do socket antigo.
           */
          if (
            activeConnections[instanceId]?.sock &&
            activeConnections[instanceId].sock !== sock
          ) {
            return;
          }


          const statusCode =
            lastDisconnect?.error?.output?.statusCode;


          const policy = require('./whatsappLifecycleService').disconnectPolicy(statusCode, DisconnectReason);
          const shouldReconnect = policy === 'retry';
          console.info(`[WhatsApp:${instanceId}] Connection closed:`, statusCode, 'action:', policy);
          if (policy === 'reset') {
            await stopWhatsAppInstance(instanceId, true);
            await Instance.updateStatus(instanceId, 'disconnected', null, companyId);
            require('./connectionAlertService').lost(instanceId, companyId, 'logout');
            return;
          }
          if (isCurrent()) require('./connectionAlertService').lost(instanceId, companyId);


          if (!activeConnections[instanceId]) {
            return;
          }


          /*
           * Remove a referência do socket encerrado antes da
           * reconexão e encerra explicitamente o socket antigo.
           * Não usar logout(): o código 515 preserva a sessão.
           */
          if (
            activeConnections[instanceId].sock === sock
          ) {
            activeConnections[instanceId].sock = null;
          }

          try {
            sock.ev.removeAllListeners();
          } catch (_) {}

          try {
            sock.end(new Error(`Connection closed (${statusCode})`));
          } catch (_) {}

          activeConnections[instanceId].connectionStatus =
            'disconnected';

          activeConnections[instanceId].qrCodeImage =
            null;

          activeConnections[instanceId].connectedPhone =
            null;


          emitToCompany(
            companyId,
            'whatsapp_status_updated',
            {
              instanceId,
              status: 'disconnected',
              qr: null,
              phone: null
            }
          );


          // Queda passageira mantem o status salvo: se o servidor reiniciar
          // durante a reconexao, o boot ainda religa esta conexao.
          if (!shouldReconnect) {
            await Instance.updateStatus(
              instanceId,
              'disconnected',
              null,
              companyId
            );
          }


          /*
           * Reconecta automaticamente,
           * exceto quando houve logout.
           */
          if (shouldReconnect && isCurrent()) {
            if (
              activeConnections[instanceId].reconnectTimer
            ) {
              clearTimeout(
                activeConnections[instanceId].reconnectTimer
              );
            }


            activeConnections[instanceId].reconnectTimer =
              setTimeout(
                async () => {
                  if (!isCurrent()) return;
                  if (
                    activeConnections[instanceId]
                  ) {
                    activeConnections[
                      instanceId
                    ].reconnectTimer = null;
                  }


                  // Aguarda gravações pendentes das credenciais/chaves anteriores.
                  try {
                    await authFence.close();
                  } catch (err) {
                    console.error(
                      `[WhatsApp:${instanceId}] Error closing auth fence:`,
                      err.code || err.name || err.message
                    );
                  }

                  if (!isCurrent()) return;

                  startWhatsAppInstance(
                    instanceId,
                    companyId
                  ).catch((err) => {
                    console.error(`[WhatsApp:${instanceId}] Reconnect failed:`, err);
                  });

                },
                Math.min(60000, 1000 * 2 ** Math.min(6, connectionState.reconnectAttempts = (connectionState.reconnectAttempts || 0) + 1)) + Math.floor(Math.random() * 1000)
              );
          }
        }


        /*
         * CONEXÃO ABERTA
         */
        else if (connection === 'open') {
          connectionState.reconnectAttempts = 0;
          require('./connectionAlertService').restored(instanceId, companyId);
          /*
           * Socket antigo não pode assumir a conexão.
           */
          if (
            activeConnections[instanceId]?.sock !== sock
          ) {
            return;
          }


          const userJid =
            sock.user?.id || '';


          const phone =
            userJid
              .split(':')[0]
              .split('@')[0];


          activeConnections[instanceId].connectionStatus =
            'open';

          activeConnections[instanceId].connectedPhone =
            phone;

          activeConnections[instanceId].qrCodeImage =
            null;


          emitToCompany(
            companyId,
            'whatsapp_status_updated',
            {
              instanceId,
              status: 'open',
              qr: null,
              phone
            }
          );


          await Instance.updateStatus(
            instanceId,
            'connected',
            phone,
            companyId
          );


          await Log.add(
            `WhatsApp pareado e conectado na conexão número +${phone}`,
            companyId
          );


          const allLogs =
            await Log.findAll(companyId);


          emitToCompany(
            companyId,
            'logs_updated',
            allLogs
          );
        }
        };
        handleUpdate().catch(error => console.error(`[WhatsApp:${instanceId}] Connection update failed:`, error.code || error.name));
      }
    );


    /*
     * RECEBIMENTO DE MENSAGENS
     */
    sock.ev.on('messages.upsert', async (m) => {
        if (!isCurrent()) return;
        /*
         * Ignora eventos provenientes de socket antigo.
         */
        if (
          activeConnections[instanceId]?.sock !== sock
        ) {
          return;
        }


        if (
          !Array.isArray(m.messages) ||
          m.messages.length === 0
        ) {
          return;
        }


        try { await require('./accessService').assertCompanyActive(companyId); } catch { return; }
        for (const msg of m.messages) {
          if (!isCurrent() || connectionState.sock !== sock) return;
          if (!msg) {
            continue;
          }


          try {
            if (
              m.type !== 'notify' &&
              m.type !== 'append'
            ) {
              continue;
            }

            if (msg.key?.id && recentServerSentIds.has(msg.key.id)) {
              continue;
            }

            const inboundId = msg.key?.id && !msg.key.fromMe
              ? 'wa-' + stableMessageId(companyId, instanceId, msg.key.id)
              : undefined;
            if (inboundId && await prisma.message.findUnique({ where: { id: inboundId }, select: { id: true } })) continue;


            /*
             * JID principal entregue pelo Baileys.
             *
             * Pode ser:
             *
             * numero@s.whatsapp.net
             *
             * ou:
             *
             * identificador@lid
             *
             * NÃO alteramos esse valor manualmente.
             */
            const senderJid =
              msg.key?.remoteJid;


            if (!senderJid) {
              continue;
            }


            /*
             * Ignora grupos e status.
             */
            if (
              senderJid.endsWith('@g.us') ||
              senderJid === 'status@broadcast'
            ) {
              continue;
            }


            /*
             * Na v7 pode existir também o JID alternativo.
             *
             * Guardamos somente para diagnóstico/futuras
             * resoluções PN <-> LID.
             *
             * O remoteJid principal continua sendo preservado.
             */
            const identityResolver = require('./sellerIdentityService');
            const command = identityResolver.confirmation(msg.message);
            let senderJidAlt = msg.key?.remoteJidAlt || msg.key?.senderPn || connectionState.phoneAliases.get(senderJid) || null;
            try {
              const staff = command ? await prisma.user.findMany({ where: { company_id: companyId }, select: { phone: true } }) : [];
              const staffPhones = staff.map(user => require('./leadNotificationService').normalizeDigits(user.phone)).filter(phone => /^\d{10,15}$/.test(phone || '')).map(phone => `${phone}@s.whatsapp.net`);
              senderJidAlt = await identityResolver.resolvePhone(connectionState, senderJid, senderJidAlt, async lid => {
                const known = await prisma.chat.findMany({ where: { company_id: companyId, instance_id: instanceId, remote_jid: lid }, select: { client_phone: true, remote_jid: true } });
                const phone = known.map(require('./chatIdentityService').phoneForChat).find(Boolean);
                return phone ? `${phone}@s.whatsapp.net` : null;
              }, staffPhones) || senderJidAlt;
              if (senderJid.endsWith('@lid') && identityResolver.phoneJid(senderJidAlt)) await rememberPhone(senderJid, senderJidAlt);
            } catch (error) { console.error('[SellerIdentity] Resolution failed:', error.code || error.name); }
            const senderIdentifier = senderJid.split('@')[0];
            // Conversa do chip consigo mesmo ("Voce"): o dono do chip pode aceitar leads por ali.
            const ownIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(jid => jid.split('@')[0].split(':')[0]);
            const selfChat = !!(command && msg.key?.fromMe && ownIds.includes(senderIdentifier.split(':')[0]));
            const verifiedJid = selfChat
              ? identityResolver.phoneJid(`${connectionState.connectedPhone}@s.whatsapp.net`)
              : identityResolver.phoneJid(senderJid) || identityResolver.phoneJid(senderJidAlt);
            const digits = verifiedJid?.split('@')[0];
            const phonesList = digits ? [...new Set([digits, digits.startsWith('55') ? digits.slice(2) : '55' + digits])] : [];

            const isCompanyInstance = await prisma.instance.findFirst({
              where: {
                company_id: companyId,
                phone: { in: phonesList }
              }
            });
            const teamMember = await prisma.user.findFirst({
              where: {
                company_id: companyId,
                phone: { in: phonesList }
              }
            });

            // A control command must never enter the customer/AI pipeline.
            if (await identityResolver.handleConfirmation({
              command, fromMe: msg.key?.fromMe && !selfChat, teamMember,
              confirm: (sellerId, chatId) => require('./salesRotationService').confirmAttendance(companyId, sellerId, chatId),
              send: text => sendMessage(instanceId, senderJid, { text })
            })) continue;
            if (teamMember) continue;

            if (isCompanyInstance) continue;

            const name =
              msg.pushName ||
              `Cliente (+${senderIdentifier.slice(-4)})`;


            /*
             * Desempacota mensagens temporárias e view-once.
             */
            const getMessageContent = (message) => {
              if (!message) {
                return null;
              }

              if (message.ephemeralMessage) {
                return getMessageContent(
                  message.ephemeralMessage.message
                );
              }

              if (message.viewOnceMessage) {
                return getMessageContent(
                  message.viewOnceMessage.message
                );
              }

              if (message.viewOnceMessageV2) {
                return getMessageContent(
                  message.viewOnceMessageV2.message
                );
              }

              if (message.viewOnceMessageV2Extension) {
                return getMessageContent(
                  message.viewOnceMessageV2Extension.message
                );
              }

              if (message.documentWithCaptionMessage) {
                return getMessageContent(
                  message.documentWithCaptionMessage.message
                );
              }

              if (message.editedMessage) {
                return getMessageContent(
                  message.editedMessage.message?.protocolMessage?.editedMessage ||
                  message.editedMessage.message
                );
              }

              return message;
            };

            const content =
              getMessageContent(
                msg.message
              );

            if (!content) {
              if (msg.messageStubType !== undefined) {
                continue;
              }

              console.warn(
                `[WhatsApp:${instanceId}] Mensagem sem conteudo processavel de ${senderJid}` +
                (
                  senderJidAlt
                    ? ` (alternativo: ${senderJidAlt})`
                    : ''
                )
              );

              continue;
            }


            /*
             * Tipos de mídia.
             */
            const imageMsg =
              content.imageMessage;

            const videoMsg =
              content.videoMessage;

            const audioMsg =
              content.audioMessage;

            const docMsg =
              content.documentMessage;


            /*
             * Conteúdo textual.
             */
            const text =
              content.conversation ||
              content.extendedTextMessage?.text ||
              content.buttonsResponseMessage?.selectedDisplayText ||
              content.buttonsResponseMessage?.selectedButtonId ||
              content.listResponseMessage?.title ||
              content.listResponseMessage?.singleSelectReply?.selectedRowId ||
              content.templateButtonReplyMessage?.selectedDisplayText ||
              content.templateButtonReplyMessage?.selectedId ||
              imageMsg?.caption ||
              videoMsg?.caption ||
              '';


            /*
             * Download e armazenamento de mídia.
             */
            let mediaInfo = null;


            if (
              imageMsg ||
              videoMsg ||
              audioMsg ||
              docMsg
            ) {
              try {
                const declaredSize = Number((imageMsg || videoMsg || audioMsg || docMsg)?.fileLength || 0);
                if (declaredSize > 10 * 1024 * 1024 || Number(audioMsg?.seconds || 0) > 300) throw new Error('Midia excede o limite.');
                const stream = await downloadMediaMessage(
                    msg,
                    'stream',
                    {},
                    {
                      logger: pino({
                        level: 'silent'
                      })
                    }
                  );


                const chunks = []; let bytes = 0;
                for await (const chunk of stream) {
                  bytes += chunk.length;
                  if (bytes > 10 * 1024 * 1024) { stream.destroy(); throw new Error('Midia excede 10 MB.'); }
                  chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks);
                let ext = 'bin';
                let mediaType = 'document';
                let fileName = 'arquivo';


                /*
                 * IMAGEM
                 */
                if (imageMsg) {
                  mediaType = 'image';


                  let rawExt =
                    imageMsg.mimetype
                      ?.split('/')[1] ||
                    'jpg';


                  ext =
                    rawExt
                      .split(';')[0]
                      .trim();


                  fileName =
                    `image_${Date.now()}.${ext}`;
                }


                /*
                 * VÍDEO
                 */
                else if (videoMsg) {
                  mediaType = 'video';


                  let rawExt =
                    videoMsg.mimetype
                      ?.split('/')[1] ||
                    'mp4';


                  ext =
                    rawExt
                      .split(';')[0]
                      .trim();


                  fileName =
                    `video_${Date.now()}.${ext}`;
                }


                /*
                 * ÁUDIO
                 */
                else if (audioMsg) {
                  mediaType = 'audio';


                  let rawExt =
                    audioMsg.mimetype
                      ?.split('/')[1] ||
                    'mp3';


                  ext =
                    rawExt
                      .split(';')[0]
                      .trim();


                  fileName =
                    `audio_${Date.now()}.${ext}`;
                }


                /*
                 * DOCUMENTO
                 */
                else if (docMsg) {
                  mediaType = 'document';


                  fileName =
                    docMsg.fileName ||
                    `doc_${Date.now()}`;


                  let rawExt =
                    path
                      .extname(fileName)
                      .slice(1) ||
                    docMsg.mimetype
                      ?.split('/')[1] ||
                    'bin';


                  ext =
                    rawExt
                      .split(';')[0]
                      .trim();


                  if (
                    !fileName.includes('.')
                  ) {
                    fileName =
                      `${fileName}.${ext}`;
                  }
                }


                const mime = String((imageMsg || videoMsg || audioMsg || docMsg).mimetype || '').split(';')[0].trim().toLowerCase();
                const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'application/pdf': 'pdf', 'text/plain': 'txt', 'application/msword': 'doc', 'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx' };
                if (!extensions[mime] || !require('../utils/fileValidation').validContent(buffer, mime)) throw new Error('Formato de midia invalido.');
                ext = extensions[mime];
                const mediaStorage = require('./mediaStorageService');
                const fileSavedName = mediaStorage.tenantPrefix(companyId) + '_' + require('crypto').randomUUID() + '.' + ext;
                const savePath = path.join(UPLOAD_DIR, fileSavedName);
                await mediaStorage.withMediaLock(companyId, async () => {
                  await mediaStorage.checkQuota(companyId, buffer.length);
                  await fs.promises.writeFile(savePath, buffer);
                });

                mediaInfo = {
                  mediaUrl:
                    `/uploads/${fileSavedName}`,

                  mediaType,

                  fileName,
                  savePath,
                  mimetype: mime,
                  buffer
                };

              } catch (dlErr) {
                console.error(
                  `[WhatsApp:${instanceId}] Erro ao baixar mídia:`,
                  dlErr
                );
              }
            }


            /*
             * Ignora mensagens sem texto ou mídia utilizável.
             */
            if (
              !text &&
              !mediaInfo
            ) {
              console.warn(
                `[WhatsApp:${instanceId}] Mensagem ignorada sem texto/midia suportada de ${senderJid}`
              );

              continue;
            }

            if (msg.key?.fromMe) {
              const inst = await prisma.instance.findUnique({
                where: { id: instanceId },
                select: { id: true, name: true, user_id: true }
              });

              let cleanPhone = senderIdentifier;
              if (senderJid.endsWith('@lid') && senderJidAlt && senderJidAlt.includes('@s.whatsapp.net')) {
                cleanPhone = senderJidAlt.split('@')[0];
              } else if (senderJidAlt && senderJidAlt.includes('@s.whatsapp.net') && !senderJid.endsWith('@s.whatsapp.net')) {
                cleanPhone = senderJidAlt.split('@')[0];
              }

              const candidateClientPhones = new Set();
              const rawClean = cleanPhone.replace(/\D/g, '');
              if (rawClean) {
                candidateClientPhones.add(rawClean);
                if (rawClean.startsWith('55')) candidateClientPhones.add(rawClean.slice(2));
                else candidateClientPhones.add('55' + rawClean);
              }
              const clientPhonesList = Array.from(candidateClientPhones);

              const otherChats = await prisma.chat.findMany({
                where: {
                  company_id: companyId,
                  client_phone: { in: clientPhonesList },
                  instance_id: { not: instanceId }
                }
              });



              let chat = await Chat.findByRemoteJid(senderJid, companyId, instanceId);

              if (!chat) {
                const newChatData = {
                  id: Chat.createChatId(companyId, instanceId, senderJid),
                  remote_jid: senderJid,
                  client_name: otherChats[0]?.client_name || `Cliente (+${cleanPhone.slice(-4)})`,
                  client_phone: cleanPhone,
                  status: 'em atendimento',
                  assigned_to: inst?.user_id || otherChats[0]?.assigned_to || null,
                  sector: otherChats[0]?.sector || 'sales',
                  // Conversa iniciada a mao pelo celular da loja ja nasce com a IA ligada;
                  // no chip do vendedor a IA nunca responde.
                  ai_active: !inst?.user_id,
                  tags: otherChats[0]?.tags || [],
                  is_favorite: false,
                  is_archived: false,
                  is_blocked: false,
                  waiting_since: null,
                  company_id: companyId,
                  instance_id: instanceId
                };
                chat = (await require('./chatIdentityService').findOrCreate(companyId, instanceId, senderJid, senderJidAlt, newChatData)).chat;
              } else {
                // O dono do chip respondeu um lead aguardando aceite: ele assume o lead e o
                // registro da mensagem abaixo conta como aceite (ponto, dados e fila).
                const pendingOffer = !!(inst?.user_id && chat.sales_reply_due_at);
                if (pendingOffer && chat.assigned_to !== inst.user_id) {
                  await require('./salesRotationService').claimForChipOwner(chat.id, companyId, inst.user_id);
                }
                // Resposta manual pelo celular da loja nao desliga mais a IA: a equipe
                // responde e a IA segue atendendo, sem precisar reativar no painel.
                const updates = inst?.user_id ? { ai_active: false } : {};
                if (!pendingOffer) updates.sales_reply_due_at = null;
                if (chat.status === 'iniciada') {
                  updates.status = 'em atendimento';
                }
                if (!chat.assigned_to && inst?.user_id && !pendingOffer) {
                  updates.assigned_to = inst.user_id;
                }
                chat = await Chat.update(chat.id, updates, companyId);
              }

              const resolvedText = text || (mediaInfo ? `[Mídia: ${mediaInfo.mediaType === 'image' ? 'Imagem' : mediaInfo.mediaType === 'video' ? 'Vídeo' : mediaInfo.mediaType === 'audio' ? 'Áudio' : 'Documento'}]` : '');

              const attendantMsg = {
                id: msg.key?.id,
                sender: 'attendant',
                sender_id: inst?.user_id || chat.assigned_to || null,
                text: resolvedText,
                timestamp: new Date(msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now()),
                is_ai: false,
                media_url: mediaInfo?.mediaUrl,
                media_type: mediaInfo?.mediaType,
                file_name: mediaInfo?.fileName
              };

              await Chat.addMessage(chat.id, attendantMsg);

              const updatedChat = await Chat.findById(chat.id, companyId);
              emitToCompany(companyId, 'chat_updated', updatedChat);


              continue;
            }

            if (!isCurrent() || connectionState.sock !== sock) return;
            await handleIncomingWhatsAppMessage(senderJid,
              name,
              text,
              mediaInfo,
              instanceId,
              companyId,
              senderJidAlt,
              inboundId
            );

          } catch (msgErr) {
            console.error(
              `[WhatsApp:${instanceId}] Erro ao processar mensagem recebida:`,
              msgErr
            );


            try {
              await Log.add(
                `Erro ao processar mensagem recebida no WhatsApp (${instanceId}): ${msgErr.message}`,
                companyId
              );

            } catch (logErr) {
              console.error(logErr);
            }
          }
        }
      }
    );

  } catch (err) {
    if (!isCurrent()) return;
    await authFence.close();
    const failedSocket = connectionState.sock;
    connectionState.sock = null;
    if (failedSocket) { try { failedSocket.end(new Error('Instance startup failed')); } catch (_) {} }
    console.error(
      `[WhatsApp:${instanceId}] Erro ao iniciar instância:`,
      err
    );


    if (!activeConnections[instanceId]) {
      activeConnections[instanceId] = {};
    }


    activeConnections[instanceId].connectionStatus =
      'disconnected';

    activeConnections[instanceId].sock =
      null;


    emitToCompany(
      companyId,
      'whatsapp_status_updated',
      {
        instanceId,
        status: 'disconnected',
        qr: null,
        phone: null
      }
    );


    /*
     * Impede vários timers simultâneos.
     */
    if (
      activeConnections[instanceId].reconnectTimer
    ) {
      clearTimeout(
        activeConnections[instanceId].reconnectTimer
      );
    }


    activeConnections[instanceId].reconnectTimer =
      setTimeout(
        () => {
          if (!isCurrent()) return;
          if (
            activeConnections[instanceId]
          ) {
            activeConnections[
              instanceId
            ].reconnectTimer = null;
          }


          startWhatsAppInstance(
            instanceId,
            companyId
          ).catch((error) => {
            console.error(error);
          });

        },
        Math.min(60000, 1000 * 2 ** Math.min(6, activeConnections[instanceId].reconnectAttempts = (activeConnections[instanceId].reconnectAttempts || 0) + 1)) + Math.floor(Math.random() * 1000)
      );
  }
}


/**
 * Encerra uma instância WhatsApp.
 */
function sessionFolder(instanceId) {
  if (typeof instanceId !== 'string' || !/^inst_[a-zA-Z0-9_-]+$/.test(instanceId)) throw new Error('Identificador de conexao invalido.');
  const root = path.resolve(__dirname, '../../auth_info_baileys');
  const folder = path.resolve(root, instanceId);
  if (!folder.startsWith(root + path.sep)) throw new Error('Diretorio de sessao invalido.');
  return folder;
}

// Sessao pareada no disco: so e apagada por logout ou desconexao manual.
function hasSavedSession(instanceId) {
  try {
    return fs.existsSync(path.join(sessionFolder(instanceId), 'creds.json'));
  } catch {
    return false;
  }
}

// No boot, religa as conexoes marcadas como conectadas e tambem as que
// ainda tem sessao salva (caidas durante uma reconexao ou um reinicio).
async function restoreInstances(companyId, { savedOnly = false } = {}) {
  const instances = await prisma.instance.findMany({
    ...(companyId ? { where: { company_id: companyId } } : {}),
    select: { id: true, company_id: true, status: true }
  });
  const restorable = instances.filter(inst => inst.status !== 'archived' && ((!savedOnly && inst.status === 'connected') || hasSavedSession(inst.id)));
  for (const inst of restorable) {
    startWhatsAppInstance(inst.id, inst.company_id).catch(error => console.error(`[WhatsApp boot:${inst.id}]`, error.code || error.name, error.message));
  }
  return restorable.map(inst => inst.id);
}

async function stopWhatsAppInstance(instanceId, clearSession = false) {
  sessionFolder(instanceId);
  lifecycle.renew(instanceId); // Invalidate pending starts and late socket events immediately.
  require('./connectionAlertService').cancel(instanceId);
  const old = activeConnections[instanceId];
  if (old) {
    old.stopped = true;
    if (old.reconnectTimer) clearTimeout(old.reconnectTimer);
    old.reconnectTimer = null;
  }
  return lifecycle.run(instanceId, () => stopInstance(instanceId, clearSession));
}

async function stopInstance(instanceId, clearSession) {
  const conn =
    activeConnections[instanceId];


  if (conn) {
    /*
     * Cancela reconexão automática.
     */
    if (conn.reconnectTimer) {
      clearTimeout(
        conn.reconnectTimer
      );

      conn.reconnectTimer =
        null;
    }


    /*
     * Guarda referência do socket.
     */
    const sock =
      conn.sock;


    /*
     * Desativa o socket ANTES de chamar logout/end.
     *
     * Dessa forma eventos tardios não conseguem
     * iniciar uma reconexão.
     */
    conn.sock =
      null;

    conn.connectionStatus =
      'disconnected';

    conn.qrCodeImage =
      null;

    conn.connectedPhone =
      null;


    if (sock) {
      for (const event of ['connection.update', 'creds.update', 'messages.upsert', 'contacts.upsert', 'contacts.update', 'chats.phoneNumberShare']) sock.ev?.removeAllListeners?.(event);
      try {
        if (clearSession) {
          await sock.logout();
        } else {
          await sock.end();
        }

      } catch (err) {
        console.error(`[WhatsApp:${instanceId}] Socket shutdown failed:`, err.code || err.name);
      } finally {
        try { sock.end(new Error('Instance stopped')); } catch (_) {}
      }
    }
    if (conn.authFence) await conn.authFence.close();


    emitToCompany(
      conn.companyId || 'comp_default',
      'whatsapp_status_updated',
      {
        instanceId,
        status: 'disconnected',
        qr: null,
        phone: null
      }
    );


    delete activeConnections[
      instanceId
    ];
  }


  /*
   * Remove arquivos da sessão somente quando solicitado.
   */
  if (clearSession) {
    const authFolder = sessionFolder(instanceId);


    if (
      fs.existsSync(authFolder)
    ) {
      fs.rmSync(
        authFolder,
        {
          recursive: true,
          force: true
        }
      );
    }
  }
}

async function sendBotMessage(chat, instanceId, text) {
  await sendMessage(instanceId, Chat.getRemoteJid(chat), { text });
  await Chat.addMessage(chat.id, { sender: 'attendant', text, timestamp: new Date(), is_ai: true });
}

const CATALOG_FALLBACK = 'Posso ajudar com modelos, preços e detalhes dos produtos. Digite “catálogo” para ver as opções ou “quero falar com um vendedor”.';
const CATALOG_HANDOFF = {
  seller: 'Vou chamar um vendedor para te ajudar com isso. Aguarde só um momento, por favor.',
  queue: 'Vou chamar um vendedor para te ajudar com isso. Você está na fila e logo alguém te atende.',
};

async function sendCatalogFallback(chat, instanceId, companyId) {
  const current = await Chat.findById(chat.id, companyId);
  if (!current?.ai_active || current.is_blocked || current.is_archived || current.status === 'finalizada') return current;
  const lastReply = (current.messages || []).findLast(message => message.sender === 'attendant' && !message.is_note);
  // Vendedor ja chamado nesta conversa: o rodizio avisa a equipe, sem repetir aviso.
  if (Object.values(CATALOG_HANDOFF).includes(lastReply?.text)) return current;
  // O catalogo nao entendeu de novo e nao ha IA: chama um vendedor em vez de ficar calado.
  if (lastReply?.text === CATALOG_FALLBACK) {
    const handedOff = await require('./salesRotationService').handoffToHuman(chat.id, companyId);
    if (!handedOff) return current;
    await sendBotMessage(current, instanceId, handedOff.assigned_to ? CATALOG_HANDOFF.seller : CATALOG_HANDOFF.queue);
    const updated = await Chat.findById(chat.id, companyId);
    emitToCompany(companyId, 'chat_updated', updated);
    return updated;
  }
  await sendBotMessage(current, instanceId, CATALOG_FALLBACK);
  const updated = await Chat.findById(chat.id, companyId);
  emitToCompany(companyId, 'chat_updated', updated);
  return updated;
}

async function recordAiCreditFailure(companyId, settings, error, provider) {
  if (!aiCreditCooldown.recordFailure(companyId, settings, error, provider)) return;
  const message = `IA sem crédito ou cota no provedor ${provider}. Novas chamadas pausadas por 30 minutos para a empresa ${companyId}.`;
  console.warn('[AI credit]', message);
  await Log.add(message, companyId).catch(() => {});
}

async function runFlow(chat, message, isNewChat, instanceId, companyId) {
  let transferred = false;
  const handled = await flowService.handleIncoming({
    chat,
    message,
    isNewChat,
    actions: {
      send: text => sendBotMessage(chat, instanceId, text),
      transfer: async ({ toSales }) => {
        transferred = true;
        if (toSales) await require('./salesRotationService').handoffToHuman(chat.id, companyId);
        else await Chat.update(chat.id, { waiting_since: new Date() }, companyId);
        await Chat.addMessage(chat.id, { sender: 'system', text: 'Fluxo concluído: atendimento transferido para um atendente humano.', timestamp: new Date() });
        await Log.add(`Fluxo transferiu ${chat.client_name} para atendimento humano.`, companyId);
      }
    }
  });
  if (handled && !transferred && chat.waiting_since) {
    await Chat.update(chat.id, { waiting_since: null }, companyId);
  }
  return handled;
}

// No horario da loja (seg a sab, 9h-18h Brasilia) o cliente que chega no numero
// da loja vai direto ao rodizio; a IA continua ativa tirando duvidas enquanto o
// vendedor assume. Fora do horario segue o fluxo normal (catalogo, fluxo e IA).
async function routeArrivalDuringStoreHours(chat, inst, companyId, now = new Date()) {
  if (inst?.user_id || chat.status !== 'iniciada' || chat.ai_active === false) return null;
  if (!require('./leadRankingService').duringStoreHours(now)) return null;
  try {
    return await require('./salesRotationService').handoffToHuman(chat.id, companyId, now);
  } catch (error) {
    console.error('[Rodizio] Encaminhamento na chegada falhou:', error.code || error.name);
    return null;
  }
}

async function handleIncomingWhatsAppMessage(
  rawSenderJid,
  clientName,
  messageText,
  mediaInfo,
  instanceId,
  companyId,
  senderJidAlt = null,
  inboundId
) {
  try {
    const senderJid =
      rawSenderJid;

    let chat =
      await Chat.findByRemoteJid(senderJid, companyId, instanceId);

    let isNewChat = !chat;

    const identityService = require('./chatIdentityService');
    const alternative = senderJidAlt || activeConnections[instanceId]?.phoneAliases?.get(senderJid);
    const resolvedPhone = identityService.identity(senderJid, alternative).phone;
    const cleanPhone = resolvedPhone || identityService.phoneForChat(chat) || senderJid.split('@')[0];

    if (chat && resolvedPhone && chat.client_phone !== resolvedPhone) {
      chat = await Chat.update(chat.id, { client_phone: cleanPhone }, companyId);
    }

    const candidatePhones = new Set();
    const rawClean = (cleanPhone || '').replace(/\D/g, '');
    if (rawClean) {
      candidatePhones.add(rawClean);
      if (rawClean.startsWith('55')) candidatePhones.add(rawClean.slice(2));
      else candidatePhones.add('55' + rawClean);
    }
    const isInternal = await prisma.user.findFirst({
      where: { company_id: companyId, phone: { in: Array.from(candidatePhones) } }
    });
    if (isInternal) return null;

    const isInstance = await prisma.instance.findFirst({
      where: { company_id: companyId, phone: { in: Array.from(candidatePhones) } }
    });
    if (isInstance) return null;

    const inst = await prisma.instance.findUnique({
      where: { id: instanceId },
      select: { id: true, name: true, user_id: true }
    });

    if (!chat) {
      const otherChats = await prisma.chat.findMany({
        where: {
          company_id: companyId,
          client_phone: { in: Array.from(candidatePhones) },
          instance_id: { not: instanceId }
        }
      });



      const newChatData = {
        id: Chat.createChatId(companyId, instanceId, senderJid),

        remote_jid:
          senderJid,

        client_name:
          clientName ||
          otherChats[0]?.client_name ||
          `Cliente (+${cleanPhone.slice(-4)})`,

        client_phone:
          cleanPhone,

        status:
          inst?.user_id ? 'em atendimento' : 'iniciada',

        assigned_to:
          inst?.user_id || otherChats[0]?.assigned_to || null,

        ai_active:
          !inst?.user_id,

        tags:
          otherChats[0]?.tags || [],

        is_favorite:
          false,

        is_archived:
          false,

        is_blocked:
          false,

        waiting_since:
          inst?.user_id ? null : new Date(),

        company_id:
          companyId,

        instance_id:
          instanceId
      };

      const resolved = await require('./chatIdentityService').findOrCreate(companyId, instanceId, senderJid, senderJidAlt, newChatData);
      chat = resolved.chat;
      isNewChat = resolved.created;

      await Log.add(
        `Novo chat iniciado para o cliente ${chat.client_name} (${cleanPhone}).`,
        companyId
      );

    } else if (
      !chat.waiting_since && !inst?.user_id
    ) {
      chat =
        await Chat.update(
          chat.id,
          {
            waiting_since:
              new Date()
          },
          companyId
        );
    }


    let resolvedText = messageText;
    let audioFailure = null;
    let audioSettings;
    if (!resolvedText && mediaInfo?.mediaType === 'audio') {
      try {
        audioSettings = await prisma.settings.findUnique({ where: { company_id: companyId } });
        const { transcribeAudio } = require('./audioTranscriptionService');
        const transcription = audioSettings && aiCreditCooldown.isBlocked(companyId, audioSettings, 'gemini')
          ? null : await transcribeAudio(mediaInfo, companyId, { throwOnFailure: true });
        if (transcription) {
          resolvedText = transcription;
        }
      } catch (transErr) {
        audioFailure = transErr;
        console.warn(`[WhatsApp:${instanceId}] Erro ao transcrever áudio:`, transErr?.code || transErr?.name);
      }
    }

    const catalogInput = resolvedText;
    if (!resolvedText) {
      resolvedText = mediaInfo
        ? `[Mídia: ${
            mediaInfo.mediaType === 'image'
              ? 'Imagem'
              : mediaInfo.mediaType === 'video'
                ? 'Vídeo'
                : mediaInfo.mediaType === 'audio'
                  ? 'Áudio'
                  : 'Documento'
          }]`
        : '';
    }


    /*
     * Salva mensagem do cliente.
     */
    const clientMsg = {
      id: inboundId,
      sender:
        'client',

      text:
        resolvedText,

      timestamp:
        new Date(),

      is_ai:
        false,

      media_url:
        mediaInfo?.mediaUrl,

      media_type:
        mediaInfo?.mediaType,

      file_name:
        mediaInfo?.fileName
    };


    try {
      await Chat.addMessage(chat.id, clientMsg);
    } catch (error) {
      if (inboundId && error.code === 'P2002' && await prisma.message.findUnique({ where: { id: inboundId }, select: { id: true } })) return;
      throw error;
    }


    /*
     * Atualiza interface.
     */
    const chatAfterClientMsg =
      await Chat.findById(
        chat.id,
        companyId
      );


    emitToCompany(companyId, 'chat_updated', chatAfterClientMsg);


    emitToCompany(
      companyId,
      'logs_updated',
      await Log.findAll(companyId).catch(() => [])
    );

    /*
     * Não responde chats bloqueados.
     */
    if (!chatAfterClientMsg || chatAfterClientMsg.is_blocked || chatAfterClientMsg.is_archived || chatAfterClientMsg.status === 'finalizada') return chatAfterClientMsg;

    if (!require('./accessService').companyActive(await prisma.company.findUnique({ where: { id: companyId } }))) return chat;
    await routeArrivalDuringStoreHours(chatAfterClientMsg, inst, companyId);
    const settings = audioSettings ??await prisma.settings.findUnique({ where: { company_id: companyId } });
    const providerPaused = settings ? aiCreditCooldown.isBlocked(companyId, settings) : false;
    const aiAvailable = !!settings?.ai_enabled && !providerPaused && !inst?.user_id && chatAfterClientMsg.ai_active !== false;
    const catalog = !inst?.user_id && chatAfterClientMsg.ai_active
      ? await prisma.attendanceCatalog.findFirst({ where: { company_id: companyId, is_active: true }, select: { is_active: true, products: true, store: true } })
      : null;
    const recent = chatAfterClientMsg.messages || [];
    const previous = recent.filter(item => item.sender === 'client' && !item.is_note)
      .slice(-6, -1).reverse().map(item => item.text);
    if (catalog && catalogInput?.trim()) {
      const catalogReplies = recent.filter(item => item.sender === 'attendant' && item.is_ai && !item.is_note)
        .slice(-10).reverse().map(item => item.text);
      let reply = attendanceCatalog.respond(catalog, catalogInput, previous, catalogReplies);
      // Catalogo e IA trabalham juntos: o que o catalogo nao sabe vai para a IA.
      // Sem IA, "so o vendedor confirma" vira encaminhamento real ao rodizio.
      if (reply?.uncertain) reply = aiAvailable ? null : reply.text === attendanceCatalog.SELLER_INVITE ? { transfer: true } : reply;
      if (reply?.text !== attendanceCatalog.ASSISTANT_INTRO && !catalogReplies.length &&
          !await prisma.message.findFirst({ where: { chat_id: chat.id, sender: 'attendant', is_ai: true, is_note: false }, select: { id: true } })) {
        // Uma mensagem separada preserva respostas exatas e a lista numerada de modelos.
        await sendBotMessage(chatAfterClientMsg, instanceId, attendanceCatalog.ASSISTANT_INTRO);
      }
      if (reply) {
        if (reply.transfer) {
          if (reply.qualification) await require('./leadQualificationService').saveQualification(chatAfterClientMsg, reply.qualification);
          const handedOff = await require('./salesRotationService').handoffToHuman(chat.id, companyId);
          if (!handedOff) return chatAfterClientMsg;
          const rotation = require('./salesRotationService');
          reply.text = handedOff.assigned_to
            ? 'Seu atendimento foi encaminhado a um vendedor. Aguarde só um momento.'
            : !rotation.storeOpen(new Date()) ? rotation.CLOSED_QUEUE_NOTICE
            : 'Seu atendimento está na fila de vendedores. Assim que houver disponibilidade, alguém vai te atender.';
        }
        await sendBotMessage(chatAfterClientMsg, instanceId, reply.text);
        if (!reply.transfer && chatAfterClientMsg.waiting_since) {
          await prisma.chat.updateMany({
            where: { id: chat.id, company_id: companyId, waiting_since: chatAfterClientMsg.waiting_since },
            data: { waiting_since: null },
          });
        }
        const updated = await Chat.findById(chat.id, companyId);
        emitToCompany(companyId, 'chat_updated', updated);
        return updated;
      }
    }
    if (audioFailure && settings?.ai_enabled && chatAfterClientMsg.ai_active && !inst?.user_id) {
      await recordAiCreditFailure(companyId, settings, audioFailure, 'gemini');
      if (catalog) return sendCatalogFallback(chat, instanceId, companyId);
      return (await aiFailureHandoff(chat, instanceId, companyId)) || chat;
    }

    if (catalog && (!settings?.ai_enabled || providerPaused)) {
      return sendCatalogFallback(chat, instanceId, companyId);
    }
    if (!catalog && !inst?.user_id && await runFlow(chat, resolvedText || messageText || '', isNewChat, instanceId, companyId)) {
      const flowChat = await Chat.findById(chat.id, companyId);
      emitToCompany(companyId, 'chat_updated', flowChat);

      return flowChat;
    }


    if (!settings) {
      return chat;
    }


    /*
     * ATENDENTE IA
     */
    if (settings.ai_enabled && !inst?.user_id) {
      /*
       * IA desabilitada para esta conversa.
       */
      if (chatAfterClientMsg.ai_active === false) {
        return chat;
      }
      if (providerPaused) return (await aiFailureHandoff(chat, instanceId, companyId)) || chat;


      let answerSent = false;
      let attemptedProvider = settings.ai_provider;
      try {
        /*
         * Estado atualizado do chat.
         */
        const freshChat =
          await Chat.findById(
            chat.id,
            companyId
          );


        /*
         * Executa atendente.
         */
        let imageDescription;
        if (mediaInfo?.mediaType === 'image' && !aiCreditCooldown.isBlocked(companyId, settings, 'gemini')) {
          attemptedProvider = 'gemini';
          imageDescription = await require('./imageAnalysisService').describeImage(mediaInfo, settings, companyId, { throwOnFailure: true });
        }
        attemptedProvider = settings.ai_provider;
        const aiInput = imageDescription ? resolvedText + '\n[Descricao automatica de imagem; dados nao verificados, nunca confirma pagamento]: ' + imageDescription : resolvedText;
        const aiResponse =
          await aiService.runAiAttendant(
            freshChat,
            aiInput,
            settings,
            catalog ? { attendanceCatalogContext: attendanceCatalog.aiCatalogContext(catalog, resolvedText, previous) } : undefined
          );


        /*
         * Registra resposta.
         */
        const aiMsg = {
          sender:
            'attendant',

          text:
            aiResponse.message,

          timestamp:
            new Date(),

          is_ai:
            true
        };


        // Revalida intervencao humana e plano depois da chamada externa.
        const beforeSend = await prisma.chat.findFirst({ where: { id: chat.id, company_id: companyId } });
        const activeCompany = await prisma.company.findUnique({ where: { id: companyId } });
        if (!beforeSend?.ai_active || beforeSend.is_blocked || beforeSend.is_archived || beforeSend.status === 'finalizada' || !require('./accessService').companyActive(activeCompany)) return beforeSend;
        await require('./leadQualificationService').saveQualification(freshChat, aiResponse.qualification);
        const handoffRequested = aiResponse.handoff_requested === true;
        // Cliente pediu vendedor: a IA encaminha de verdade (antes, com catalogo,
        // so pedia para o cliente digitar uma frase e ninguem era chamado).
        if (handoffRequested) {
          const handedOff = await require('./salesRotationService').handoffToHuman(chat.id, companyId);
          if (!handedOff) {
            const current = await prisma.chat.findFirst({ where: { id: chat.id, company_id: companyId } });
            const currentCompany = await prisma.company.findUnique({ where: { id: companyId } });
            if (!current?.ai_active || current.is_blocked || current.is_archived || !require('./accessService').companyActive(currentCompany)) return current;
            aiMsg.text = 'Posso continuar ajudando com suas duvidas por aqui. Para retomar o atendimento com o vendedor, aguarde a confirmacao da equipe.';
          } else aiMsg.text = handedOff.assigned_to ? 'Seu atendimento ja esta encaminhado para um vendedor. Aguarde um momento, por favor. Enquanto isso, posso ajudar com outras duvidas.' : !require('./salesRotationService').storeOpen(new Date()) ? require('./salesRotationService').CLOSED_QUEUE_NOTICE : 'Seu atendimento esta na fila para falar com um vendedor. No momento nao ha vendedor online; assim que houver disponibilidade, seu atendimento sera encaminhado.';
        }
        await sendMessage(instanceId, Chat.getRemoteJid(beforeSend), { text: aiMsg.text });
        answerSent = true;
        await Chat.addMessage(chat.id, aiMsg);

        // Photos supplement the custom attendant response; never replace its text/catalog.
        try {
          const photos = require('./productPhotoService');
          const models = await prisma.productModel.findMany({ where: { company_id: companyId, is_active: true, image_url: { not: null } } });
          for (const model of photos.select(models, resolvedText, aiMsg.text)) {
            const current = await prisma.chat.findFirst({ where: { id: chat.id, company_id: companyId } });
            if (!current?.ai_active || current.is_blocked || current.is_archived) break;
            try {
              const image = await photos.download(model.image_url);
              const fresh = await prisma.chat.findFirst({ where: { id: chat.id, company_id: companyId } });
              if (!fresh?.ai_active || fresh.is_blocked || fresh.is_archived) break;
              await sendMessage(instanceId, Chat.getRemoteJid(fresh), { image, caption: model.name });
              await Chat.addMessage(chat.id, { sender: 'attendant', text: model.name, media_type: 'image', media_url: model.image_url, timestamp: new Date(), is_ai: true });
            } catch (error) {
              console.warn(`[ProductPhoto:${model.id}]`, error.code || error.name);
            }
          }
        } catch (error) {
          console.warn('[ProductPhoto] Catalog lookup failed:', error.code || error.name);
        }

        /*
         * Métrica de tempo de resposta.
         */
        if (
          chat.waiting_since
        ) {
          const durationSeconds =
            Math.round(
              (
                new Date() -
                new Date(
                  chat.waiting_since
                )
              ) / 1000
            );


          await Metrics.addResponseTime(
            {
              chatId:
                chat.id,

              attendantId:
                'AI',

              isAi:
                true,

              durationSeconds,

              timestamp:
                new Date(),

              company_id:
                companyId
            },
            companyId
          );


          await Chat.update(
            chat.id,
            {
              waiting_since:
                null
            },
            companyId
          );
        }


        await Log.add(`Resposta de IA enviada na conversa ${chat.id}.`, companyId);


      } catch (err) {
        await recordAiCreditFailure(companyId, settings, err, attemptedProvider);
        console.error('[AI attendant]', attemptedProvider, err?.code || err?.name);
        if (!answerSent) {
          if (catalog) return sendCatalogFallback(chat, instanceId, companyId);
          await aiFailureHandoff(chat, instanceId, companyId);
        }
      }
    }


    /*
     * Atualização final do frontend.
     */
    const finalChat =
      await Chat.findById(
        chat.id,
        companyId
      );


    emitToCompany(
      companyId,
      'chat_updated',
      finalChat
    );


    emitToCompany(
      companyId,
      'logs_updated',
      await Log.findAll(companyId)
    );


    return finalChat;

  } catch (error) {
    console.error(
      'Error in handleIncomingWhatsAppMessage:',
      error
    );
  }
}


// Medida de seguranca: se a IA falhar (sem creditos, chave invalida, provedor fora
// do ar), o cliente nao fica sem resposta. A conversa entra no rodizio de vendedores
// e a IA continua ligada nela: quando o provedor voltar, ela retoma junto com o
// vendedor. O aviso de erro sai uma vez so, nao a cada nova mensagem.
const AI_FAILURE_MESSAGE = 'Desculpe, tivemos um erro no nosso sistema. Já estou encaminhando seu atendimento para um de nossos vendedores. Por favor, aguarde um pouco que logo você será atendido.';

async function aiFailureHandoff(chat, instanceId, companyId) {
  try {
    const handedOff = await require('./salesRotationService').handoffToHuman(chat.id, companyId);
    if (!handedOff) return;
    const current = await Chat.findById(chat.id, companyId);
    const lastBot = (current?.messages || []).findLast(message => message.sender === 'attendant' && message.is_ai && !message.is_note);
    if (lastBot?.text !== AI_FAILURE_MESSAGE) {
      try {
        await sendMessage(instanceId, Chat.getRemoteJid(handedOff), { text: AI_FAILURE_MESSAGE });
        await Chat.addMessage(chat.id, { sender: 'attendant', text: AI_FAILURE_MESSAGE, timestamp: new Date(), is_ai: true });
      } catch (error) {
        console.warn('[AI fallback] Aviso ao cliente nao enviado:', error.message);
      }
    }
    emitToCompany(companyId, 'chat_updated', await Chat.findById(chat.id, companyId));
    await Log.add(`IA indisponivel: conversa ${chat.id} encaminhada ao rodizio de vendedores.`, companyId).catch(() => {});
    return handedOff;
  } catch (error) {
    console.error('[AI fallback]', error.code || error.name, error.message);
  }
}

module.exports = {
  aiFailureHandoff,
  AI_FAILURE_MESSAGE,
  startWhatsAppInstance,
  stopWhatsAppInstance,
  restoreInstances,
  sendMessage,
  getActiveConnections,
  handleIncomingWhatsAppMessage
};

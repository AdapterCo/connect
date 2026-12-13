const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { db, reset, install } = require('./helpers/memory-prisma');
install();
// Fora do horario da loja: estes testes cobrem o fluxo normal, sem o rodizio na chegada.
require('../src/services/leadRankingService').duringStoreHours = () => false;

const service = require('../src/services/attendanceCatalogService');
const txt = [
  'Categoria: Scooters',
  '1. Vitte 500W',
  '- Garantia: 1 ano',
  '- Especificações: Motor 500W · Lítio 48V 20Ah · Autonomia 20 a 25 km',
  '- À vista (dinheiro ou Pix): R$ 3.499,99',
  '- Parcelas (cartão): 5x R$ 772,00 · 10x R$ 399,00',
  '2. T8 500W',
  '- Garantia: Não informada (consultar vendedor)',
  '- Especificações: Motor 500W · Autonomia não informada',
  '- À vista: R$ 4.499,99',
  '3. T8 800W',
  '- À vista: R$ 5.499,99',
].join('\n');
const store = { address: 'Rua de teste, 42', hours: 'Segunda a sábado, 9h às 18h', payments: 'Dinheiro, Pix e cartão.' };

test('reads the numbered WhatsApp catalog and preserves each quoted price exactly', () => {
  const products = service.parseText(txt.replace(/\n/g, '\r\n'));
  assert.equal(products.length, 3);
  assert.equal(products[0].cashCents, 349999);
  assert.deepEqual(products[0].installments, [{ count: 5, cents: 77200 }, { count: 10, cents: 39900 }]);
  assert.equal(products[0].category, 'Scooters');
  assert.equal(products[1].warranty, '');
  assert.throws(() => service.parseText('1. Vitte\n- Preço: 3499'), /Preço inválido/);
  assert.throws(() => service.parseText(txt + '\n4. Vitte 500W'), /duplicado/);
});

test('answers in free text, follows up on the last model and never fabricates installments or stock', () => {
  const catalog = { is_active: true, store, products: service.parseText(txt) };
  const reply = (question, history) => service.respond(catalog, question, history);
  assert.match(reply('quanto custa a Vitte 500W?').text, /R\$ 3\.499,99/);
  assert.match(reply('E quanto fica em 10 x?', ['valor da Vitte 500W']).text, /10x de R\$ 399,00/);
  assert.match(reply('E em 10 vezes?', ['valor da Vitte 500W']).text, /10x de R\$ 399,00/);
  assert.match(reply('E em 12x?', ['Vitte 500W']).text, /vendedor/);
  assert.match(reply('quanto é a T8?').text, /T8 500W[\s\S]*T8 800W/);
  assert.equal(reply('quanto custa a T8 900W?').text, service.SELLER_INVITE);
  assert.ok(reply('onde fica a loja?').text.startsWith(store.address));
  assert.ok(reply('vocês aceitam cartão?').text.startsWith(store.payments));
  assert.equal(reply('T8 500W pronta entrega?').text, service.SELLER_INVITE);
  assert.match(reply('qual a autonomia da T8 500W?').text, /vendedor/);
  assert.match(reply('qual a autonomia da Vitte 500W?').text, /Autonomia 20 a 25 km/);
  assert.equal(reply('quero falar com um vendedor').transfer, true);
  assert.equal(reply('não quero falar com um vendedor'), null);
  assert.equal(service.respond({ ...catalog, is_active: false }, 'Vitte 500W'), null);
});

test('preview does not publish and tenant managers can only access their own catalog', async () => {
  reset();
  for (const id of ['one', 'two']) db.company.push({ id, is_active: true });
  db.user.push(
    { id: 'a', role: 'admin', company_id: 'one' },
    { id: 'm', role: 'supervisor', company_id: 'two' },
    { id: 's', role: 'seller', company_id: 'one' },
  );
  const { generateToken } = require('../src/config/auth');
  const server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = (user, path, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}/api/attendance-catalog${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${generateToken(db.user.find(item => item.id === user))}` },
    body: body && JSON.stringify(body),
  });
  try {
    assert.equal((await call('s', '')).status, 403);
    assert.equal((await call('a', '/preview', 'POST', { text: txt })).status, 200);
    assert.equal(db.attendanceCatalog.length, 0);
    assert.equal((await call('a', '', 'PUT', { text: txt, store, is_active: true, company_id: 'two' })).status, 200);
    assert.equal(db.attendanceCatalog[0].company_id, 'one');
    assert.equal((await (await call('m', '')).json()).products.length, 0);
    const testReply = await (await call('a', '/test', 'POST', { question: 'Vitte 500W' })).json();
    assert.match(testReply.reply.text, /3\.499,99/);
    assert.equal((await call('a', '', 'PUT', { text: 'Arquivo incorreto', store, is_active: true })).status, 400);
    assert.equal(db.attendanceCatalog[0].products.length, 3);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('technical follow-ups recognize information, details and specifications after installments', () => {
  const catalog = { is_active: true, store, products: service.parseText(txt) };
  for (const question of ['informações', 'detalhes', 'especificações', 'Me passa as especificações técnicas', 'Me conta mais']) {
    const reply = service.respond(catalog, question, ['no cartão?', 'T8 500W', 'valor T8?']);
    assert.match(reply.text, /^\*T8 500W\*\nEspecificações:\n• Motor 500W\n\nQuer ver o preço ou as opções no cartão\?$/, question);
  }
  assert.match(service.respond(catalog, 'informações da Vitte 500W').text, /Lítio 48V 20Ah/);
  assert.equal(service.respond(catalog, 'informações').text, 'Qual modelo você quer consultar?');
  assert.match(service.respond(catalog, 'detalhes da T8 800W').text, /vendedor/);
});

test('modelos opens the paginated catalog and leaves named product questions intact', () => {
  const products = service.parseText(txt);
  const catalog = { is_active: true, store, products: [...products, ...Array.from({ length: 8 }, (_, i) => ({ ...products[0], name: `Extra ${i + 1}` }))] };
  const reply = question => service.respond(catalog, question).text;
  for (const question of ['Modelos?', 'Me manda os modelos', 'Quero ver modelos, por favor']) {
    assert.equal(reply(question), reply('catálogo'));
  }
  assert.match(reply('modelos'), /página 2/);
  assert.match(reply('modelos página 2'), /Extra 8/);
  assert.match(reply('valor da T8 500W'), /^\*T8 500W\*\nÀ vista: R\$ 4\.499,99/);
});

test('family names include every variant even when a product exactly matches the family name', () => {
  const products = service.parseText([
    '1. Cytron', '- À vista: R$ 11.599,99',
    '2. Cytron Geração 2 AG 22', '- À vista: R$ 9.299,99', '- Parcelas: 10x R$ 1.069,00',
    ...Array.from({ length: 7 }, (_, i) => `${i + 3}. Cytron V${i + 1}\n- À vista: R$ 10.500,00`),
    '10. Outro modelo', '- À vista: R$ 4.499,99',
  ].join('\n'));
  const catalog = { is_active: true, store, products };
  const list = service.respond(catalog, 'Quanto custa a Cytron?').text;
  assert.match(list, /1\. Cytron Geração 2 AG 22 — R\$ 9\.299,99 à vista/);
  assert.match(list, /9\. Cytron — R\$ 11\.599,99 à vista/);
  assert.doesNotMatch(list, /Outro modelo/);
  assert.equal(service.respond(catalog, 'Cytron').text, list);
  assert.match(service.respond(catalog, 'Cytron Geração 2 AG 22').text, /^\*Cytron Geração 2 AG 22\*\nÀ vista: R\$ 9\.299,99/);

  const missing = service.respond(catalog, '10', ['Cytron'], [list]).text;
  assert.match(missing, /Essa opção não está disponível/);
  const selected = service.respond(catalog, 'opção 1', ['10', 'Cytron'], [missing, list]).text;
  assert.match(selected, /^\*Cytron Geração 2 AG 22\*\nÀ vista: R\$ 9\.299,99/);
  const installments = service.respond(catalog, 'no cartão?', ['opção 1', 'Cytron'], [selected, list]);
  assert.match(installments.text, /Cytron Geração 2 AG 22[\s\S]*10x de R\$ 1\.069,00/);
  assert.match(service.respond(catalog, '9', ['Cytron'], [list]).text, /^\*Cytron\*\nÀ vista: R\$ 11\.599,99/);
});

test('catalog guides customers to payment and hands off only after confirmed buying intent', () => {
  const catalog = { is_active: true, store, products: service.parseText(txt) };
  const reply = (question, previous = [], replies = []) => service.respond(catalog, question, previous, replies);
  assert.match(reply('quanto custa a Vitte 500W?').text, /prefere à vista ou quer ver as opções no cartão/);
  const card = reply('no cartão?', ['Vitte 500W']).text;
  assert.match(card, /Quer seguir com a compra desse modelo\?$/);
  const accepted = reply('sim', ['no cartão?', 'Vitte 500W'], [card]);
  assert.match(accepted.text, /como prefere pagar/);
  assert.equal(accepted.transfer, undefined);
  assert.deepEqual(reply('Pix', ['sim', 'no cartão?', 'Vitte 500W'], [accepted.text]), {
    transfer: true, qualification: { product: 'Vitte 500W', catalog_confirmed: true, payment: 'Pix', purchase_confirmed: true },
  });
  assert.equal(reply('quero comprar a Vitte 500W no Pix').qualification.payment, 'Pix');
  assert.equal(reply('quanto custa a Vitte 500W no Pix?').transfer, undefined);
  assert.equal(reply('Como posso comprar a Vitte 500W?').transfer, undefined);
  assert.match(reply('vou pensar').text, /Tudo bem/);
});

test('short pagination, continuations and category requests stay in the catalog', () => {
  const products = service.parseText(txt);
  products.push(...Array.from({ length: 12 }, (_, i) => ({ ...products[0], name: `Patinete ${i + 1}`, category: 'Patinetes elétricos' })));
  const catalog = { is_active: true, store, products };
  const reply = (question, previous = []) => service.respond(catalog, question, [], previous).text;
  const first = reply('modelos de patinetes');
  assert.match(first, /Página 1 de 2/);
  assert.doesNotMatch(first, /T8 500W/);
  assert.equal(reply('mais', [first]), reply('página 2', [first]));
  assert.equal(reply('mais', ['*Produtos*\n• Item\nPara ver mais, diga “catálogo página 2”.']), reply('página 2'));
  assert.match(reply('página 2', [first]), /Patinete 12/);
  assert.match(reply('página 3'), /última página/);
  assert.match(reply('página 2'), /Página 2 de 2/);
  assert.equal(reply('Qual o prazo para entrega?'), 'Pronta entrega');
  assert.equal(reply('Qual o prazo de envio?'), 'Pronta entrega');
  assert.equal(reply('Quando chega?'), 'Pronta entrega');
  assert.equal(reply('Qual o valor do frete?'), service.SELLER_INVITE);
  assert.equal(reply('Qual o prazo do financiamento?'), service.SELLER_INVITE);
});

test('standalone greetings introduce the virtual assistant without replacing direct questions', () => {
  const catalog = { is_active: true, store, products: service.parseText(txt) };
  for (const greeting of ['Oi!', 'Olá, boa tarde!', 'Bom dia, tudo bem?']) {
    assert.equal(service.respond(catalog, greeting).text, service.ASSISTANT_INTRO);
  }
  assert.match(service.respond(catalog, 'Olá, quanto custa a Vitte 500W?').text, /3\.499,99/);
  assert.equal(service.respond(catalog, 'Olá, qual o prazo de entrega?').text, 'Pronta entrega');
});

test('credit cooldown isolates providers and companies and resets when settings change or it expires', () => {
  const cooldown = require('../src/services/aiCreditCooldown');
  const settings = { ai_provider: 'openai', updated_at: new Date(0) };
  const wrapped = new Error('request failed', { cause: { status: 402 } });
  assert.equal(cooldown.recordFailure('credit-test', settings, { status: 429, message: 'rate limit' }, 'openai', 10), false);
  assert.equal(cooldown.recordFailure('credit-test', settings, wrapped, 'openai', 10), true);
  assert.equal(cooldown.isBlocked('credit-test', settings, 'openai', 11), true);
  assert.equal(cooldown.isBlocked('credit-test', settings, 'gemini', 11), false);
  assert.equal(cooldown.isBlocked('other', settings, 'openai', 11), false);
  assert.equal(cooldown.isBlocked('credit-test', settings, 'openai', 10 + cooldown.COOLDOWN_MS), false);
  assert.equal(cooldown.recordFailure('credit-test', settings, wrapped, 'openai', 10 + cooldown.COOLDOWN_MS), true);
  assert.equal(cooldown.isBlocked('credit-test', { ...settings, updated_at: new Date(1) }, 'openai', 11 + cooldown.COOLDOWN_MS), false);
});

test('an incoming WhatsApp text gets the saved answer with AI disabled and no flow', async t => {
  reset();
  const jid = '5511999999999@s.whatsapp.net';
  db.company.push({ id: 'one', is_active: true });
  db.settings.push({ company_id: 'one', ai_enabled: false, ai_provider: 'gemini' });
  db.instance.push({ id: 'store', company_id: 'one' });
  db.chat.push({ id: 'chat', remote_jid: jid, client_name: 'Cliente', client_phone: '5511999999999', company_id: 'one', instance_id: 'store', status: 'iniciada', ai_active: true, messages: [] });
  db.attendanceCatalog.push({ company_id: 'one', is_active: true, products: service.parseText(txt), store });
  const whatsapp = require('../src/services/whatsappService');
  const { prisma } = require('./helpers/memory-prisma');
  const findFirst = prisma.chat.findFirst;
  t.mock.method(prisma.chat, 'findFirst', async args => {
    const chat = await findFirst(args);
    return chat && args.include?.messages
      ? { ...chat, messages: db.message.filter(message => message.chat_id === chat.id) }
      : chat;
  });
  const ai = t.mock.method(require('../src/services/aiService'), 'runAiAttendant', async () => {
    throw Object.assign(new Error('insufficient_quota'), { status: 429 });
  });
  const handoff = t.mock.method(require('../src/services/salesRotationService'), 'handoffToHuman', async () => ({ ...db.chat[0], assigned_to: 's1' }));
  const flow = t.mock.method(require('../src/services/flowService'), 'handleIncoming', async () => false);
  const dispatched = [];
  const connections = whatsapp.getActiveConnections();
  connections.store = {
    connectionStatus: 'open',
    sock: {
      user: { id: '5511000000000@s.whatsapp.net' },
      async sendMessage(to, content, options) {
        dispatched.push([to, content.text]);
        return { key: { id: options.messageId } };
      },
    },
  };
  try {
    await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Qual o preço da Vitte 500W?', null, 'store', 'one');
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0][0], jid);
    assert.equal(dispatched[0][1], service.ASSISTANT_INTRO);
    assert.match(dispatched[1][1], /3\.499,99/);
    db.settings[0].ai_enabled = true;
    for (const followUp of ['no cartão?', 'informações', 'Especificações']) {
      await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', followUp, null, 'store', 'one');
    }
    assert.equal(dispatched.length, 5);
    assert.match(dispatched[2][1], /10x de R\$ 399,00/);
    for (const [, message] of dispatched.slice(3)) assert.match(message, /Especificações:[\s\S]+Motor 500W/);
    assert.equal(ai.mock.callCount(), 0);
    assert.equal(flow.mock.callCount(), 0);
    await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Você pode me ajudar a escolher?', null, 'store', 'one');
    await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Funciona bem na subida?', null, 'store', 'one');
    assert.equal(ai.mock.callCount(), 1);
    assert.match(ai.mock.calls[0].arguments[3].attendanceCatalogContext, /Vitte 500W/);
    // Sem IA e o catalogo sem entender de novo: chama um vendedor, nunca fica calado.
    assert.equal(dispatched.length, 7);
    assert.match(dispatched[5][1], /Posso ajudar com modelos/);
    assert.match(dispatched[6][1], /Vou chamar um vendedor/);
    assert.equal(db.chat[0].ai_active, true);
    assert.equal(handoff.mock.callCount(), 1);
    await whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', 'Vitte 500W', null, 'store', 'one');
    assert.equal(dispatched.length, 8);
    assert.match(dispatched[7][1], /3\.499,99/);
  } finally {
    delete connections.store;
  }
});

async function catalogChat(t, { aiEnabled, aiReply }) {
  reset();
  const jid = '5511999999999@s.whatsapp.net';
  db.company.push({ id: 'catalog-ai', is_active: true });
  db.settings.push({ company_id: 'catalog-ai', ai_enabled: aiEnabled, ai_provider: 'gemini' });
  db.instance.push({ id: 'store', company_id: 'catalog-ai' });
  db.chat.push({ id: 'chat', remote_jid: jid, client_name: 'Cliente', client_phone: '5511999999999', company_id: 'catalog-ai', instance_id: 'store', status: 'iniciada', ai_active: true, messages: [] });
  db.message.push({ id: 'intro', chat_id: 'chat', sender: 'attendant', is_ai: true, is_note: false, text: service.ASSISTANT_INTRO, timestamp: new Date(0) });
  db.attendanceCatalog.push({ company_id: 'catalog-ai', is_active: true, products: service.parseText(txt), store });
  const whatsapp = require('../src/services/whatsappService');
  const { prisma } = require('./helpers/memory-prisma');
  const findFirst = prisma.chat.findFirst;
  t.mock.method(prisma.chat, 'findFirst', async args => {
    const chat = await findFirst(args);
    return chat && args.include?.messages ? { ...chat, messages: db.message.filter(message => message.chat_id === chat.id) } : chat;
  });
  const ai = t.mock.method(require('../src/services/aiService'), 'runAiAttendant', async () => ({ message: aiReply, qualification: {}, handoff_requested: false }));
  const handoff = t.mock.method(require('../src/services/salesRotationService'), 'handoffToHuman', async () => ({ ...db.chat[0], assigned_to: 's1' }));
  t.mock.method(require('../src/services/flowService'), 'handleIncoming', async () => false);
  const dispatched = [];
  const connections = whatsapp.getActiveConnections();
  connections.store = { connectionStatus: 'open', sock: { user: { id: '5511000000000@s.whatsapp.net' }, async sendMessage(to, content, options) { if (content.text) dispatched.push(content.text); return { key: { id: options.messageId } }; } } };
  t.after(() => { delete connections.store; });
  const ask = text => whatsapp.handleIncomingWhatsAppMessage(jid, 'Cliente', text, null, 'store', 'catalog-ai');
  return { ai, handoff, dispatched, ask };
}

test('what the catalog cannot answer goes to the AI with the catalog data', async t => {
  const { ai, handoff, dispatched, ask } = await catalogChat(t, { aiEnabled: true, aiReply: 'O frete para sua região sai por R$ 50.' });
  await ask('Qual o valor do frete?');
  assert.equal(ai.mock.callCount(), 1);
  assert.ok(ai.mock.calls[0].arguments[3].attendanceCatalogContext);
  assert.deepEqual(dispatched, ['O frete para sua região sai por R$ 50.']);
  assert.ok(!dispatched.some(text => text.includes(service.SELLER_INVITE)));
  assert.equal(handoff.mock.callCount(), 0);
  // O que o catalogo sabe continua saindo dele, sem gastar IA.
  await ask('quanto custa a Vitte 500W?');
  assert.equal(ai.mock.callCount(), 1);
  assert.match(dispatched[1], /3\.499,99/);
});

test('without AI a question only a seller can confirm goes straight to the seller rotation', async t => {
  const { ai, handoff, dispatched, ask } = await catalogChat(t, { aiEnabled: false });
  await ask('Qual o valor do frete?');
  assert.equal(ai.mock.callCount(), 0);
  assert.equal(handoff.mock.callCount(), 1);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0], /encaminhado a um vendedor/);
});

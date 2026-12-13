const MAX_TEXT = 200_000;
const MAX_PRODUCTS = 200;
const SELLER_INVITE = 'Para confirmar isso, é só me responder: quero falar com um vendedor.';
const ASSISTANT_INTRO = 'Olá! Sou o assistente virtual da loja. Posso responder perguntas sobre modelos, preços, formas de pagamento, endereço e horário. Pode mandar sua pergunta!';
const STORE_LIMITS = { address: 400, hours: 200, payments: 300 };
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const formatMoney = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = value => formatMoney.format(value / 100).replace(/\u00a0/g, ' ');
const currencyPattern = '(?:\\d{1,3}(?:\\.\\d{3})+|\\d+),\\d{2}';
const cents = value => Number(value.replace(/\D/g, ''));

class CatalogError extends Error {}

function clean(value, limit) {
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(value)) throw new CatalogError('Texto inválido ou acima do tamanho permitido.');
  return value.trim();
}

function parseText(input) {
  const text = clean(input, MAX_TEXT);
  const products = [];
  const names = new Set();
  let current;
  let category = 'Produtos';
  const finish = () => {
    if (!current) return;
    if (products.length >= MAX_PRODUCTS) throw new CatalogError('Importe no máximo 200 produtos por arquivo.');
    if (names.has(normalize(current.name))) throw new CatalogError(`Nome duplicado: ${current.name}.`);
    names.add(normalize(current.name));
    products.push(current);
    current = null;
  };

  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const header = line.match(/^\d{1,4}[.)]\s+(.+)$/);
    const field = line.match(/^[-•]\s*([^:]+):\s*(.*)$/);
    if (header) {
      finish();
      const name = clean(header[1], 120);
      if (!normalize(name)) throw new CatalogError(`Nome inválido na linha ${index + 1}.`);
      current = { name, category, warranty: '', specs: '', cashCents: null, installments: [] };
    } else if (/^(?:#{1,3}\s+|categoria:\s*)/i.test(line)) {
      finish();
      category = clean(line.replace(/^(?:#{1,3}\s+|categoria:\s*)/i, ''), 80) || 'Produtos';
    } else if (current && field) {
      const label = normalize(field[1]);
      const value = clean(field[2], 1400);
      if (!value || /^(?:n[aã]o informad[ao]|a consultar|consultar vendedor)/i.test(value)) continue;
      if (label === 'garantia') current.warranty = value;
      else if (label === 'especificacoes' || label === 'ficha tecnica') current.specs = value;
      else if (/^(?:a vista|preco)(?: |$)/.test(label)) {
        const match = value.match(new RegExp('^R\\$\\s*(' + currencyPattern + ')$', 'i'));
        if (!match || !Number.isSafeInteger(cents(match[1])) || cents(match[1]) <= 0) throw new CatalogError(`Preço inválido na linha ${index + 1}. Use R$ 1.234,56.`);
        current.cashCents = cents(match[1]);
      } else if (/^(?:parcelas|parcelamento)(?: |$)/.test(label)) {
        const installments = value.split(/\s*[·;|]\s*/).map(piece => {
          const match = piece.match(new RegExp('^([1-9]\\d?)\\s*x\\s*R\\$\\s*(' + currencyPattern + ')$', 'i'));
          if (!match || !Number.isSafeInteger(cents(match[2])) || cents(match[2]) <= 0) throw new CatalogError(`Parcela inválida na linha ${index + 1}. Use 10x R$ 399,00.`);
          return { count: Number(match[1]), cents: cents(match[2]) };
        });
        if (installments.length > 24 || new Set(installments.map(item => item.count)).size !== installments.length) throw new CatalogError(`Parcelas repetidas ou acima do limite na linha ${index + 1}.`);
        current.installments = installments.sort((a, b) => a.count - b.count);
      } else throw new CatalogError(`Campo não reconhecido na linha ${index + 1}: ${field[1]}.`);
    } else throw new CatalogError(`Formato não reconhecido na linha ${index + 1}. Use produtos numerados e campos com hífen.`);
  }
  finish();
  if (!products.length) throw new CatalogError('Nenhum produto encontrado. Comece com “1. Nome do produto”.');
  return products;
}

function storeDetails(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CatalogError('Informe os dados da loja.');
  return Object.fromEntries(Object.entries(STORE_LIMITS).map(([key, limit]) => [key, clean(input[key] ?? '', limit)]));
}

const contains = (sentence, phrase) => (' ' + sentence + ' ').includes(' ' + phrase + ' ');
function findMatches(products, words) {
  if (!words) return [];
  const indexed = products.map(product => ({ product, name: normalize(product.name) }));
  const inFamily = (name, family) => name === family || name.startsWith(family + ' ');
  // Um nome exato pode também ser o prefixo das variantes publicadas.
  const prefix = indexed.filter(item => inFamily(item.name, words));
  if (prefix.length) return prefix.map(item => item.product);
  const full = indexed.filter(item => contains(words, item.name));
  if (full.length) {
    const specific = full.filter(item => !full.some(other => other !== item && contains(other.name, item.name)));
    return indexed.filter(item => specific.some(match => inFamily(item.name, match.name))).map(item => item.product);
  }
  const tokens = words.split(' ').filter(word => word.length > 2 || /\d/.test(word));
  return tokens.length ? indexed.filter(item => tokens.every(word => contains(item.name, word))).map(item => item.product) : [];
}

const SPEC_WORD = /^(?:ficha|dados|caracteristicas?|informacao|informacoes|detalhes?|especificacao|especificacoes|autonomia|bateria|motor|potencia|velocidade|carga|cores)$/;
const QUERY_WORDS = /^(?:oi|ola|bom|boa|dia|noite|tarde|qual|quais|quanto|quantos|custa|preco|valor|fica|sai|seria|do|da|de|no|na|o|a|os|as|e|em|por|favor|quero|pode|gostaria|saber|sobre|tem|voces|me|diz|dizer|fale|fala|passa|passar|envia|enviar|mais|modelo|produto|tecnic[oa]s?|garantia|parcelas?|parcelad[oa]|parcelamento|cartao|credito|pix|vista|dinheiro|peso|suporta|km|faz|anda|dura|como|funciona|manda|mostra|ver|um|uma|dele|dela|ele|ela|esse|essa|desse|dessa)$/;
const MORE_DETAILS = /\b(?:fala|fale|conta|conte) mais\b/;
const PURCHASE_REQUEST = /\b(?:quero|vou|gostaria de|vamos|pode) (?:comprar|fechar|levar|ficar com)\b/;
const PURCHASE_QUESTION = 'Quer seguir com a compra desse modelo?';
const PURCHASE_PAYMENT = 'Para avançar com a compra, como prefere pagar: Pix, dinheiro ou cartão?';
const PAYMENT = { pix: 'Pix', dinheiro: 'Dinheiro', cartao: 'Cartão' };
const stripQuery = words => words.replace(MORE_DETAILS, '').replace(/\b\d{1,2}\s*x\b/g, '').split(' ').filter(word => word && !QUERY_WORDS.test(word) && !SPEC_WORD.test(word)).join(' ');
const showPrice = product => product.cashCents == null ? '' : `À vista: ${money(product.cashCents)}`;
const showList = items => items.map(product => `• ${product.name}${product.cashCents == null ? '' : ` — ${money(product.cashCents)} à vista`}`).join('\n');
const VARIANT_PROMPT = 'Qual destes modelos você quer consultar?';
const INVALID_CHOICE = 'Essa opção não está disponível. Responda com um número da última lista ou com o nome completo do modelo.';
const choice = words => /^(?:(?:opcao|numero) )?(\d{1,3})$/.exec(words);

function showVariants(matches) {
  const sorted = [...matches].sort((a, b) =>
    (a.cashCents ?? Infinity) - (b.cashCents ?? Infinity) || a.name.localeCompare(b.name, 'pt-BR'));
  const rows = sorted.map((item, index) =>
    `${index + 1}. ${item.name}${item.cashCents == null ? '' : ` — ${money(item.cashCents)} à vista`}`);
  return [VARIANT_PROMPT, ...rows, 'Responda com o número da opção ou com o nome completo.'].join('\n');
}

function readChoice(products, latestReply, number) {
  if (!latestReply?.startsWith(VARIANT_PROMPT + '\n')) return undefined;
  const line = latestReply.split('\n').find(text => text.startsWith(number + '. '));
  const name = line?.slice(String(number).length + 2).replace(/ — R\$ [\d.]+,\d{2} à vista$/, '');
  return products.find(item => item.name === name) || null;
}

const CATEGORY_ALIASES = [
  ['patinete', 'patinetes'], ['bicicleta', 'bicicletas', 'bike', 'bikes'],
  ['scooter', 'scooters'], ['moto', 'motos', 'motocicleta', 'motocicletas'],
  ['triciclo', 'triciclos'],
];
const categoryTokens = value => normalize(value).split(' ').map(word => CATEGORY_ALIASES.find(group => group.includes(word))?.[0] || word);

function renderPage(products, page, category) {
  const filters = category ? categoryTokens(category) : [];
  const items = filters.length ? products.filter(item => {
    const tokens = categoryTokens(item.category + ' ' + item.name);
    return filters.every(word => tokens.includes(word));
  }) : products;
  if (!items.length) return { text: category ? 'Não encontrei modelos nessa categoria. Digite “catálogo” para ver os produtos cadastrados.' : SELLER_INVITE };
  const limit = 10;
  const total = Math.ceil(items.length / limit);
  if (page > total) return { text: 'Você já chegou à última página. Digite “catálogo” para voltar ao início.' };
  const lines = [category ? `*Catálogo: ${category}*` : '*Catálogo*', `Página ${page} de ${total}`];
  let group;
  for (const item of items.slice((page - 1) * limit, page * limit)) {
    if (group !== item.category) { group = item.category; lines.push(`*${group}*`); }
    lines.push(showList([item]));
  }
  if (page < total) lines.push(`Digite “mais” ou “página ${page + 1}” para continuar.`);
  lines.push('Qual modelo chamou sua atenção?');
  return { text: lines.join('\n') };
}

// Respostas em que o catalogo nao sabe de fato a resposta. Com a IA disponivel,
// a pergunta vai para ela (com os dados do catalogo); sem IA, um "so um vendedor
// confirma" vira encaminhamento real ao rodizio, nunca um pedido de frase pronta.
const UNCERTAIN = new Set(['Qual modelo você quer consultar?', 'Qual modelo você quer comprar? Posso conferir os dados e ajudar com o próximo passo.']);
const isUncertain = text => typeof text === 'string' && (text.includes(SELLER_INVITE) || UNCERTAIN.has(text) || text.startsWith('Não encontrei modelos'));

function respond(catalog, input, previousMessages = [], previousCatalogReplies = []) {
  const reply = answer(catalog, input, previousMessages, previousCatalogReplies);
  return reply?.text && isUncertain(reply.text) ? { ...reply, uncertain: true } : reply;
}

function answer(catalog, input, previousMessages, previousCatalogReplies) {
  if (!catalog?.is_active || typeof input !== 'string') return null;
  const words = normalize(input).replace(/\b(\d{1,2}) vezes\b/g, '$1x');
  if (!words) return null;
  if (/^(?:(?:oi+|ola|opa|e ai)(?: (?:bom dia|boa tarde|boa noite))?|bom dia|boa tarde|boa noite)(?: (?:tudo bem|tudo bom|tudo certo))?$/.test(words)) {
    return { text: ASSISTANT_INTRO };
  }
  if (!/\bnao (?:quero|preciso|gostaria)\b/.test(words) &&
      /\b(?:falar com|me passar para|chama|chame)\s+(?:um |uma |o |a )?(?:vendedor[ae]?|atendente|humano|alguem)\b|^(?:vendedor[ae]?|atendente)$/.test(words)) return { transfer: true };
  if (/^(?:vou pensar|so (?:estou )?(?:olhando|pesquisando)|nao quero comprar)(?: por enquanto)?$/.test(words)) {
    return { text: 'Tudo bem! Se quiser comparar modelos ou tirar alguma dúvida, estou por aqui.' };
  }
  if (/^(?:qual (?:o )?)?prazo$|\b(?:prazo (?:para |de |da |pra )?(?:a |o )?(?:entrega|entregar|envio|chegar)|tempo (?:para |de )?(?:a |o )?(?:entrega|entregar|envio|chegar)|quanto tempo (?:.* )?(?:entrega|entregar|chega|demora)|(?:quando|em quantos dias) (?:.* )?(?:entrega|entregam|entregar|chega|chegar)|demora (?:para |pra )?(?:entregar|chegar))\b/.test(words)) {
    return { text: 'Pronta entrega' };
  }
  if (/\b(?:estoque|pronta entrega|disponivel|disponibilidade|frete|prazo|desconto|financiamento|cnh|emplacamento|documentacao)\b/.test(words)) return { text: SELLER_INVITE };

  const { products, store } = catalog;
  if (/\b(?:endereco|localizacao|onde fica|onde voces ficam|como chegar)\b/.test(words)) return { text: store.address ? store.address + '\n\nQuer ver alguns modelos antes de passar na loja?' : SELLER_INVITE };
  if (/\b(?:horario|que horas|a que horas|abre|fecha|funcionamento)\b/.test(words)) return { text: store.hours ? store.hours + '\n\nJá tem algum modelo em mente para a sua visita?' : SELLER_INVITE };
  if (/\b(?:formas? de pagamento|meios? de pagamento|como pagar|como posso pagar|aceita(?:m)? pix|aceita(?:m)? cartao)\b/.test(words)) return { text: store.payments ? store.payments + '\n\nQual modelo você quer que eu consulte para você?' : SELLER_INVITE };
  const page = /^(?:mais (?:modelos|produtos)|(?:(?:catalogo|modelos) )?pagina)\s+(\d{1,2})$/.exec(words);
  const next = /^(?:mais(?: modelos| produtos)?|(?:proxima|seguinte)(?: pagina)?|pagina seguinte)(?: por favor)?$/.test(words);
  if (page || next) {
    let previous;
    for (const text of previousCatalogReplies) {
      const current = /^\*Catálogo(?:: ([^*\n]+))?\*\nPágina (\d+) de \d+/u.exec(text);
      if (current) { previous = { category: current[1], page: Number(current[2]) }; break; }
      const legacy = /\nPara ver mais, diga “catálogo página (\d+)”\.$/u.exec(text);
      if (legacy) { previous = { page: Number(legacy[1]) - 1 }; break; }
    }
    const category = words.startsWith('catalogo pagina') ? '' : previous?.category;
    return renderPage(products, page ? Math.max(1, Number(page[1])) : (previous?.page || 0) + 1, category);
  }
  const category = /^(?:(?:quais|me manda os|me mostra os|quero ver os) )?(?:modelos|catalogo|lista) (?:de|da|do) (.{1,80})$/.exec(words.replace(/ por favor$/, ''))?.[1];
  if (category && /^(?:produtos|modelos|loja)$/.test(category)) return renderPage(products, 1);
  if (category && (categoryTokens(category).some(word => CATEGORY_ALIASES.some(([name]) => name === word)) || !findMatches(products, category).length)) {
    return renderPage(products, 1, category);
  }
  const categoryOnly = categoryTokens(words);
  if (categoryOnly.length === 1 && CATEGORY_ALIASES.some(([name]) => name === categoryOnly[0])) return renderPage(products, 1, words);
  const models = /^(?:(?:me manda|me mostra|me envie|quero ver|pode mandar|pode me mostrar) )?(?:os )?modelos(?: por favor)?$/.test(words);
  if (!category && (models || /\b(?:catalogo|lista de produtos|quais produtos|quais modelos)\b/.test(words))) return renderPage(products, 1);

  const parcel = /\b(?:parcelas?|parcelamento|parcelad[oa]|cartao|\d+\s*x)\b/.test(words);
  const warranty = /\bgarantia\b/.test(words);
  const specs = words.split(' ').some(word => SPEC_WORD.test(word)) || MORE_DETAILS.test(words);
  const price = /\b(?:preco|valor|quanto|custa|vista|pix)\b/.test(words);
  const latestReply = previousCatalogReplies[0];
  const explicitPurchase = PURCHASE_REQUEST.test(words) && !/\bnao (?:quero|vou|gostaria|vamos|pode)\b/.test(words)
    && !/\b(?:como|posso|sera que|quanto|preco|valor|custa)\b/.test(words) && !input.includes('?');
  const acceptedPurchase = latestReply?.endsWith(PURCHASE_QUESTION) && /^(?:sim|quero|pode|claro|confirmo|fechado|vamos)$/.test(words);
  const paymentReply = /^(?:(?:prefiro|vou pagar|pago|pode ser) )?(?:(?:no|em|com|via) )?(pix|dinheiro|cartao)(?: de credito)?$/.exec(words);
  const continuedPurchase = latestReply?.endsWith(PURCHASE_PAYMENT) && paymentReply;
  const buying = explicitPurchase || acceptedPurchase || continuedPurchase;
  const paymentOptions = new Set(explicitPurchase ? words.match(/\b(?:pix|dinheiro|cartao)\b/g) : paymentReply?.slice(1));
  const payment = paymentOptions.size === 1 ? PAYMENT[[...paymentOptions][0]] : undefined;
  const query = category || (acceptedPurchase || continuedPurchase ? '' : stripQuery(explicitPurchase ? words.replace(PURCHASE_REQUEST, ' ') : words));
  const requestedChoice = choice(words);
  const choiceList = latestReply === INVALID_CHOICE
    ? previousCatalogReplies.find(text => text.startsWith(VARIANT_PROMPT + '\n'))
    : latestReply;
  const selected = requestedChoice ? readChoice(products, choiceList, Number(requestedChoice[1])) : undefined;
  if (selected === null) return { text: INVALID_CHOICE };
  let matches = selected ? [selected] : (requestedChoice ? [] : findMatches(products, query));
  if (!matches.length && buying && !query) {
    const model = /^\*([^*\n]+)\*\n/u.exec(latestReply || '')?.[1];
    if (model) matches = products.filter(item => item.name === model);
  }
  if (!matches.length && !query && (parcel || warranty || specs || price || buying)) {
    for (const message of previousMessages.slice(0, 5)) {
      if (typeof message !== 'string') continue;
      const priorWords = normalize(message);
      const namedReply = choice(priorWords) && /^\*([^*\n]+)\*\n/u.exec(latestReply || '')?.[1];
      const priorMatches = namedReply
        ? products.filter(item => item.name === namedReply)
        : (choice(priorWords) ? [] : findMatches(products, stripQuery(priorWords)));
      if (priorMatches.length) { matches = priorMatches; break; }
    }
  }
  if (!matches.length) {
    if (buying) return { text: 'Qual modelo você quer comprar? Posso conferir os dados e ajudar com o próximo passo.' };
    if (price || parcel || warranty || specs) return { text: query ? SELLER_INVITE : 'Qual modelo você quer consultar?' };
    return null;
  }
  if (matches.length > 1) return { text: showVariants(matches) };
  const [product] = matches;
  if (buying) {
    if (!payment) return { text: `*${product.name}*\n${PURCHASE_PAYMENT}` };
    return { transfer: true, qualification: { product: product.name, catalog_confirmed: true, payment, purchase_confirmed: true } };
  }
  const lines = [`*${product.name}*`];
  if (parcel) {
    const requested = words.match(/\b(\d{1,2})\s*x\b/);
    const options = product.installments.filter(item => !requested || item.count === Number(requested[1]));
    lines.push(options.length ? 'No cartão: ' + options.map(item => `${item.count}x de ${money(item.cents)}`).join(' · ') : SELLER_INVITE);
  }
  if (warranty) lines.push(product.warranty ? `Garantia: ${product.warranty}` : SELLER_INVITE);
  if (specs) {
    const requested = words.match(/\b(?:autonomia|bateria|motor|potencia|velocidade|cores)\b/)?.[0];
    const field = { autonomia: /\bautonomia\b/, bateria: /\b(?:bateria|litio|chumbo)\b/, motor: /\bmotor\b/, potencia: /\bmotor\b/, velocidade: /\bvelocidade\b|\d+ km h\b/, cores: /\bcores\b/ }[requested];
    const parts = product.specs.split(/\s*·\s*/).filter(part => part.trim() && !/\bnao informad[ao]\b/.test(normalize(part)));
    const details = field ? parts.find(part => field.test(normalize(part))) : parts.map(part => '• ' + part).join('\n');
    lines.push(details ? 'Especificações:\n' + details : SELLER_INVITE);
  }
  if (price || (!parcel && !warranty && !specs)) lines.push(showPrice(product) || SELLER_INVITE);
  if (!parcel && !warranty && !specs && !price && product.warranty) lines.push(`Garantia: ${product.warranty}`);
  if (!lines.includes(SELLER_INVITE)) {
    const question = parcel ? PURCHASE_QUESTION
      : specs || warranty ? 'Quer ver o preço ou as opções no cartão?'
        : /\b(?:pix|dinheiro)\b/.test(words) ? PURCHASE_QUESTION : product.installments.length ? 'Você prefere à vista ou quer ver as opções no cartão?' : PURCHASE_QUESTION;
    if (!latestReply?.endsWith(question)) lines.push('', question);
  }
  return { text: [...new Set(lines)].join('\n') };
}

function aiCatalogContext(catalog, question, previousMessages) {
  const matched = [question, ...previousMessages.slice(0, 5)].flatMap(text => findMatches(catalog.products, stripQuery(normalize(text))));
  const products = [...new Set(matched)].slice(0, 4).map(item => ({
    name: item.name, price: showPrice(item), warranty: item.warranty, specs: item.specs.slice(0, 500),
    installments: item.installments.map(option => `${option.count}x de ${money(option.cents)}`),
  }));
  return JSON.stringify({ store: catalog.store, products });
}

module.exports = { MAX_TEXT, SELLER_INVITE, ASSISTANT_INTRO, CatalogError, parseText, storeDetails, respond, aiCatalogContext };

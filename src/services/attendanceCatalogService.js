const MAX_TEXT = 200_000;
const MAX_PRODUCTS = 200;
const SELLER_INVITE = 'Para confirmar isso, é só me responder: quero falar com um vendedor.';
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
  const full = products.filter(item => contains(words, normalize(item.name)));
  if (full.length) return full.filter(item => !full.some(other => other !== item && contains(normalize(other.name), normalize(item.name))));
  const tokens = words.split(' ').filter(word => word.length > 2 || /\d/.test(word));
  return tokens.length ? products.filter(item => {
    const name = normalize(item.name);
    return tokens.every(word => contains(name, word));
  }) : [];
}

const SPEC_WORD = /^(?:ficha|dados|caracteristicas?|informacao|informacoes|detalhes?|especificacao|especificacoes|autonomia|bateria|motor|potencia|velocidade|carga|cores)$/;
const QUERY_WORDS = /^(?:oi|ola|bom|boa|dia|noite|tarde|qual|quais|quanto|quantos|custa|preco|valor|fica|sai|seria|do|da|de|no|na|o|a|os|as|e|em|por|favor|quero|pode|gostaria|saber|sobre|tem|voces|me|diz|dizer|fale|fala|passa|passar|envia|enviar|mais|modelo|produto|tecnic[oa]s?|garantia|parcelas?|parcelad[oa]|parcelamento|cartao|credito|pix|vista|dinheiro|peso|suporta|km|faz|anda|dura|como|funciona|manda|mostra|ver|um|uma|dele|dela|ele|ela|esse|essa|desse|dessa)$/;
const MORE_DETAILS = /\b(?:fala|fale|conta|conte) mais\b/;
const stripQuery = words => words.replace(MORE_DETAILS, '').replace(/\b\d{1,2}\s*x\b/g, '').split(' ').filter(word => word && !QUERY_WORDS.test(word) && !SPEC_WORD.test(word)).join(' ');
const showPrice = product => product.cashCents == null ? '' : `À vista: ${money(product.cashCents)}`;
const showList = items => items.map(product => `• ${product.name}${product.cashCents == null ? '' : ` — ${money(product.cashCents)} à vista`}`).join('\n');

function respond(catalog, input, previousMessages = []) {
  if (!catalog?.is_active || typeof input !== 'string') return null;
  const words = normalize(input).replace(/\b(\d{1,2}) vezes\b/g, '$1x');
  if (!words) return null;
  if (!/\bnao (?:quero|preciso|gostaria)\b/.test(words) &&
      /\b(?:falar com|me passar para|chama|chame)\s+(?:um |uma |o |a )?(?:vendedor[ae]?|atendente|humano|alguem)\b|^(?:vendedor[ae]?|atendente)$/.test(words)) return { transfer: true };
  if (/\b(?:estoque|pronta entrega|disponivel|disponibilidade|frete|prazo|desconto|financiamento|cnh|emplacamento|documentacao)\b/.test(words)) return { text: SELLER_INVITE };

  const { products, store } = catalog;
  if (/\b(?:endereco|localizacao|onde fica|onde voces ficam|como chegar)\b/.test(words)) return { text: store.address || SELLER_INVITE };
  if (/\b(?:horario|que horas|a que horas|abre|fecha|funcionamento)\b/.test(words)) return { text: store.hours || SELLER_INVITE };
  if (/\b(?:formas? de pagamento|meios? de pagamento|como pagar|como posso pagar|aceita(?:m)? pix|aceita(?:m)? cartao)\b/.test(words)) return { text: store.payments || SELLER_INVITE };
  const page = /^(?:mais (?:modelos|produtos)|(?:catalogo|modelos) pagina)\s+(\d{1,2})$/.exec(words);
  const models = /^(?:(?:me manda|me mostra|me envie|quero ver|pode mandar|pode me mostrar) )?(?:os )?modelos(?: por favor)?$/.test(words);
  if (page || models || /\b(?:catalogo|lista de produtos|quais produtos|quais modelos)\b/.test(words)) {
    if (!products.length) return { text: SELLER_INVITE };
    const limit = 10;
    const offset = page ? (Math.max(1, Number(page[1])) - 1) * limit : 0;
    const slice = products.slice(offset, offset + limit);
    if (!slice.length) return { text: 'Não há mais modelos nessa página. Digite “catálogo” para voltar ao início.' };
    const lines = [];
    let group;
    for (const item of slice) {
      if (group !== item.category) { group = item.category; lines.push(`*${group}*`); }
      lines.push(showList([item]));
    }
    if (products.length > offset + limit) lines.push(`Para ver mais, diga “catálogo página ${Math.floor(offset / limit) + 2}”.`);
    return { text: lines.join('\n') };
  }

  const parcel = /\b(?:parcelas?|parcelamento|parcelad[oa]|cartao|\d+\s*x)\b/.test(words);
  const warranty = /\bgarantia\b/.test(words);
  const specs = words.split(' ').some(word => SPEC_WORD.test(word)) || MORE_DETAILS.test(words);
  const price = /\b(?:preco|valor|quanto|custa|vista|pix)\b/.test(words);
  const query = stripQuery(words);
  let matches = findMatches(products, query);
  if (!matches.length && !query && (parcel || warranty || specs || price)) {
    for (const message of previousMessages.slice(0, 5)) {
      if (typeof message !== 'string') continue;
      const priorMatches = findMatches(products, stripQuery(normalize(message)));
      if (priorMatches.length) { matches = priorMatches; break; }
    }
  }
  if (!matches.length) {
    if (price || parcel || warranty || specs) return { text: query ? SELLER_INVITE : 'Qual modelo você quer consultar?' };
    return null;
  }
  if (matches.length > 1) return { text: `Qual destes modelos você quer consultar?\n${showList(matches.slice(0, 6))}` };
  const [product] = matches;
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
  return { text: [...new Set(lines)].join('\n') };
}

module.exports = { MAX_TEXT, SELLER_INVITE, CatalogError, parseText, storeDetails, respond };

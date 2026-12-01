import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import api, { apiErrorMessage } from '../services/api';

type Product = {
  name: string;
  category: string;
  warranty: string;
  specs: string;
  cashCents: number | null;
  installments: { count: number; cents: number }[];
};
type Store = { address: string; hours: string; payments: string };
type Catalog = { is_active: boolean; products: Product[]; store: Store; updated_at: string | null };
type Draft = { name: string; text: string; products: Product[] };

const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const storeFields = [
  { key: 'address', label: 'Endereço e referência', max: 400 },
  { key: 'hours', label: 'Horário de atendimento', max: 200 },
  { key: 'payments', label: 'Formas de pagamento', max: 300 },
] as const;
const sample = 'Categoria: Scooters\n1. Vitte 500W\n- Garantia: 1 ano\n- Especificações: Motor 500W · Bateria 48V 20Ah\n- À vista (dinheiro ou Pix): R$ 3.499,99\n- Parcelas (cartão): 5x R$ 772,00 · 10x R$ 399,00';

export default function AttendanceCatalog() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [question, setQuestion] = useState('');
  const [reply, setReply] = useState('');

  useEffect(() => {
    let disposed = false;
    api.get<Catalog>('/attendance-catalog').then(({ data }) => {
      if (!disposed) setCatalog(data);
    }).catch(err => {
      if (!disposed) setError(apiErrorMessage(err, 'Não foi possível carregar o catálogo.'));
    });
    return () => { disposed = true; };
  }, []);

  async function preview(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    setDraft(null);
    setNotice('');
    setError('');
    if (!file) return;
    if (!/\.txt$/i.test(file.name) || file.size > 800_000) {
      setError('Escolha um arquivo .txt de até 800 KB.');
      return;
    }
    setBusy(true);
    try {
      const bytes = await file.arrayBuffer();
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        text = new TextDecoder('windows-1252').decode(bytes);
      }
      const { data } = await api.post<{ products: Product[] }>('/attendance-catalog/preview', { text });
      setDraft({ name: file.name, text, products: data.products });
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível ler esse arquivo.'));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!catalog || busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const { data } = await api.put<Catalog>('/attendance-catalog', {
        is_active: catalog.is_active,
        store: catalog.store,
        ...(draft ? { text: draft.text } : {}),
      });
      setCatalog(data);
      setDraft(null);
      setReply('');
      setNotice(data.is_active ? 'Configuração salva. O atendimento está ativo no WhatsApp da loja.' : 'Configuração salva. O atendimento está desativado no WhatsApp.');
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível salvar o catálogo.'));
    } finally {
      setBusy(false);
    }
  }

  async function simulate(event: FormEvent) {
    event.preventDefault();
    if (busy || !question.trim()) return;
    setBusy(true);
    setReply('');
    setError('');
    try {
      const { data } = await api.post<{ reply: { text?: string; transfer?: boolean } | null }>('/attendance-catalog/test', { question: question.trim() });
      setReply(data.reply?.transfer ? 'Esta pergunta acionaria o rodízio de vendedores.' : data.reply?.text || 'Nenhuma resposta do catálogo para essa pergunta.');
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível testar essa pergunta.'));
    } finally {
      setBusy(false);
    }
  }

  const products = draft?.products || catalog?.products || [];
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-bold text-gray-50">Catálogo de atendimento</h1>
        <p className="mt-1 text-sm text-gray-400">Use um TXT para responder perguntas de produtos pelo WhatsApp sem IA. O catálogo de atendimento não altera o estoque comercial.</p>
      </div>
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      {notice && <p role="status" className="text-sm text-green-300">{notice}</p>}
      {!catalog ? (!error && <p className="text-gray-400">Carregando catálogo…</p>) : (
        <>
          <form onSubmit={save} className="space-y-5 rounded-xl border border-gray-700 bg-gray-800 p-5">
            <fieldset disabled={busy} className="space-y-4">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-100">
                <input type="checkbox" checked={catalog.is_active} onChange={event => setCatalog({ ...catalog, is_active: event.target.checked })} />
                Ativar respostas no WhatsApp da loja
              </label>
              <label className="block space-y-2 text-sm text-gray-200">
                <span className="block font-medium">Importar catálogo (.txt)</span>
                <input type="file" accept=".txt,text/plain" onChange={preview} className="block w-full text-sm text-gray-300" />
              </label>
              <details className="text-sm text-gray-400">
                <summary className="cursor-pointer text-gray-200">Ver formato do arquivo</summary>
                <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-gray-900 p-3">{sample}</pre>
              </details>
              <div className="grid gap-3 md:grid-cols-3">
                {storeFields.map(({ key, label, max }) => (
                  <label key={key} className="space-y-1 text-sm text-gray-200">
                    <span>{label}</span>
                    <textarea rows={3} maxLength={max} value={catalog.store[key]} onChange={event => setCatalog({ ...catalog, store: { ...catalog.store, [key]: event.target.value } })} className="block w-full rounded-lg border border-gray-600 bg-gray-900 p-2 text-gray-100" />
                  </label>
                ))}
              </div>
            </fieldset>
            {draft && <p className="text-sm text-amber-300">{draft.name} está em prévia. Publicar vai substituir os produtos do catálogo de atendimento atual.</p>}
            <div className="flex flex-wrap gap-3">
              <button type="submit" disabled={busy} className="btn btn-primary">{draft ? 'Publicar catálogo' : 'Salvar configuração'}</button>
              {draft && <button type="button" disabled={busy} onClick={() => setDraft(null)} className="btn btn-secondary">Descartar prévia</button>}
            </div>
          </form>
          {products.length > 0 && (
            <section className="space-y-2">
              <h2 className="font-semibold text-gray-100">{draft ? 'Prévia' : 'Catálogo salvo'} · {products.length} {products.length === 1 ? 'produto' : 'produtos'}</h2>
              {products.map(product => (
                <details key={product.name} className="rounded-lg border border-gray-700 p-3 text-sm">
                  <summary className="cursor-pointer text-gray-100">{product.name}{product.cashCents != null && ` — ${currency.format(product.cashCents / 100)} à vista`}</summary>
                  <p className="mt-2 text-gray-400">{product.category} {product.warranty && `· Garantia: ${product.warranty}`}</p>
                  {product.specs && <p className="mt-1 text-gray-300">{product.specs}</p>}
                  {product.installments.length > 0 && <p className="mt-1 text-gray-300">{product.installments.map(item => `${item.count}x ${currency.format(item.cents / 100)}`).join(' · ')}</p>}
                </details>
              ))}
            </section>
          )}
          <form onSubmit={simulate} className="space-y-2 rounded-xl border border-gray-700 p-5">
            <label htmlFor="catalog-question" className="block font-semibold text-gray-100">Testar o catálogo salvo</label>
            <div className="flex flex-wrap gap-2">
              <input id="catalog-question" value={question} onChange={event => setQuestion(event.target.value)} maxLength={500} placeholder="Quanto custa a Vitte 500W?" className="min-w-40 flex-1 rounded-lg border border-gray-600 bg-gray-900 p-2 text-sm text-gray-100" />
              <button type="submit" disabled={busy || !question.trim()} className="btn btn-secondary">Simular resposta</button>
            </div>
            {reply && <p role="status" className="whitespace-pre-wrap rounded-lg bg-gray-900 p-3 text-sm text-gray-200">{reply}</p>}
          </form>
        </>
      )}
    </div>
  );
}

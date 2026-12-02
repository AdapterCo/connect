import { useState, type ChangeEvent, type FormEvent } from 'react';
import api, { apiErrorMessage } from '../services/api';
import type { Instance } from '../types';

type Preview = {
  total: number;
  new_count: number;
  duplicate_count: number;
  ignored_count: number;
  existing_chat: boolean;
  pending: boolean;
  can_queue: boolean;
  signature: string;
  preview: { sender: 'client' | 'attendant'; timestamp: string; text: string }[];
};
type ImportResult = { imported_count: number; queued: boolean };
const inputClass = 'w-full rounded-lg border border-gray-600 bg-gray-900 p-2 text-sm text-gray-100';
const displayTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Etc/GMT+3' });

export default function WhatsAppHistoryRecovery({ instances }: { instances: Instance[] }) {
  const [instanceId, setInstanceId] = useState('');
  const [file, setFile] = useState<{ name: string; text: string; authors: string[] } | null>(null);
  const [customer, setCustomer] = useState('');
  const [phone, setPhone] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [queue, setQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const endpoint = `/instances/${encodeURIComponent(instanceId)}/recover-history`;

  function resetPreview() {
    setPreview(null);
    setQueue(false);
    setResult(null);
    setError('');
  }

  async function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    event.target.value = '';
    if (!chosen) return;
    setFile(null);
    setCustomer('');
    resetPreview();
    if (!/\.txt$/i.test(chosen.name) || chosen.size > 800_000) {
      setError('Selecione o arquivo .txt da conversa, sem mídia. O limite do arquivo é 800 KB.');
      return;
    }
    setBusy(true);
    try {
      const bytes = await chosen.arrayBuffer();
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { text = new TextDecoder('windows-1252').decode(bytes); }
      const { data } = await api.post<{ participants: string[] }>(endpoint + '/preview', { text });
      setFile({ name: chosen.name, text, authors: data.participants });
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível ler a exportação.'));
    } finally { setBusy(false); }
  }

  const payload = () => ({ text: file?.text, customer, phone, from, to: to || from });

  async function simulate(event: FormEvent) {
    event.preventDefault();
    resetPreview();
    if (!file || !customer || !instanceId || !phone || !from) return;
    setBusy(true);
    try {
      const { data } = await api.post<Preview>(endpoint + '/preview', payload());
      setPreview(data);
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível preparar a prévia.'));
    } finally { setBusy(false); }
  }

  async function save() {
    if (!preview?.new_count || busy) return;
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post<ImportResult>(endpoint + '/import', { ...payload(), signature: preview.signature, queue });
      setPreview(null);
      setQueue(false);
      setResult(data);
      setFile(null);
      setCustomer('');
      setPhone('');
    } catch (err) {
      setError(apiErrorMessage(err, 'Não foi possível importar as mensagens.'));
    } finally { setBusy(false); }
  }

  return (
    <section className="mt-3 max-w-4xl space-y-4 rounded-xl border border-gray-700 bg-gray-800 p-4">
      <div>
        <h3 className="font-semibold text-gray-100">Recuperar uma conversa do WhatsApp</h3>
        <p className="mt-1 text-sm text-gray-300">Use um TXT de conversa individual exportado sem mídia. Os horários são lidos como UTC−03:00. Respostas presentes no arquivo contam como atendimento sem identificar se foram humanas ou automáticas.</p>
      </div>
      <form onSubmit={simulate} className="space-y-3">
        <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm text-gray-200">
            <span>Linha da loja</span>
            <select className={inputClass} value={instanceId} onChange={e => { setInstanceId(e.target.value); setFile(null); setCustomer(''); resetPreview(); }}>
              <option value="">Escolha uma linha</option>
              {instances.map(instance => <option key={instance.id} value={instance.id}>{instance.name}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-sm text-gray-200">
            <span>Arquivo do WhatsApp</span>
            <input type="file" accept=".txt,text/plain" disabled={!instanceId} className={inputClass} onChange={selectFile} />
            {file && <span className="block break-all text-xs text-gray-400">{file.name}</span>}
          </label>
          {file && (
            <>
              <label className="space-y-1 text-sm text-gray-200">
                <span>Qual participante é o cliente?</span>
                <select className={inputClass} value={customer} required onChange={e => { setCustomer(e.target.value); resetPreview(); }}>
                  <option value="">Escolha pelo nome no TXT</option>
                  {file.authors.map(author => <option key={author}>{author}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-sm text-gray-200">
                <span>Número do cliente com 55 e DDD</span>
                <input type="tel" className={inputClass} value={phone} required onChange={e => { setPhone(e.target.value); resetPreview(); }} />
              </label>
              <label className="space-y-1 text-sm text-gray-200">
                <span>Primeiro dia</span>
                <input type="date" className={inputClass} value={from} required onChange={e => { setFrom(e.target.value); resetPreview(); }} />
              </label>
              <label className="space-y-1 text-sm text-gray-200">
                <span>Último dia (opcional)</span>
                <input type="date" className={inputClass} value={to} min={from} onChange={e => { setTo(e.target.value); resetPreview(); }} />
              </label>
            </>
          )}
        </fieldset>
        {file && <button type="submit" className="btn btn-secondary" disabled={busy}>Conferir prévia</button>}
      </form>
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      {result && <p role="status" className="text-sm text-green-300">{result.imported_count} mensagem(ns) importada(s). {result.queued ? 'O contato entrou na fila do rodízio.' : 'O contato não foi colocado no rodízio.'}</p>}
      {preview && (
        <div className="space-y-3 rounded-lg border border-gray-700 bg-gray-900 p-3 text-sm text-gray-200">
          <h4 className="font-semibold">Prévia · {preview.existing_chat ? 'Conversa já cadastrada' : 'Novo contato'}</h4>
          <p>{preview.new_count} novas · {preview.duplicate_count} já registradas · {preview.ignored_count} itens ignorados no período</p>
          <p>{preview.pending ? 'Nenhuma resposta posterior encontrada.' : 'Foi encontrada uma resposta posterior à mensagem do cliente.'}</p>
          {preview.preview.length > 0 && (
            <ul className="space-y-2">
              {preview.preview.map((message, index) => (
                <li key={index} className="border-b border-gray-800 pb-2">
                  <span className="text-xs text-gray-400">{displayTime.format(new Date(message.timestamp))} · {message.sender === 'client' ? 'Cliente' : 'Loja'}</span>
                  <p className="whitespace-pre-wrap break-words">{message.text}</p>
                </li>
              ))}
            </ul>
          )}
          {preview.can_queue && <label className="flex items-center gap-2"><input type="checkbox" checked={queue} disabled={busy} onChange={e => setQueue(e.target.checked)} /> Colocar este contato no rodízio</label>}
          {!preview.existing_chat && !queue && preview.new_count > 0 && <p className="text-xs text-gray-400">O novo histórico ficará em Conversas → Arquivadas, com automação pausada.</p>}
          <button type="button" className="btn btn-primary" disabled={busy || !preview.new_count} onClick={save}>Importar mensagens</button>
        </div>
      )}
    </section>
  );
}

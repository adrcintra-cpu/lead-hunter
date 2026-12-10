import { useCallback, useEffect, useState } from 'react';
import { Copy, KeyRound, Plug, ShieldOff } from 'lucide-react';
import { useApp } from '@/store/AppStore';
import { supabase } from '@/lib/supabase';
import { formatDateTime } from '@/core/utils';
import { ConfirmDialog, ErrorBox, Spinner } from '@/components/ui';

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
interface EventRow {
  tool: string;
  ok: boolean;
  summary: string | null;
  created_at: string;
}

const TOOL_LABEL: Record<string, string> = {
  cadastrar_prospects: 'Cadastrou prospects',
  consultar_leads: 'Consultou leads',
  fila_engajamento_hoje: 'Viu a fila de engajamento',
  resultados_semana: 'Viu os resultados da semana',
  atualizar_lead: 'Atualizou um lead',
  definir_proximo_passo: 'Definiu um próximo passo',
  consultar_tarefas: 'Viu as tarefas',
  concluir_tarefa: 'Concluiu uma tarefa',
  reportar_erro_beelie: 'Reportou erro do Beelie',
};

const endpoint = `${(import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/+$/, '') ?? ''}/functions/v1/muse-connector`;

async function call(body: Record<string, unknown>) {
  if (!supabase) throw new Error('Disponível só no modo real.');
  const { data, error } = await supabase.functions.invoke('muse-connector/manage', { body });
  if (error) {
    const ctx = (error as { context?: Response }).context;
    const msg = ctx ? await ctx.json().then((j: { error?: string }) => j.error).catch(() => null) : null;
    throw new Error(msg || (/not found|404/i.test(error.message) ? 'O conector ainda não foi publicado no Supabase.' : error.message));
  }
  return data as { keys?: KeyRow[]; events?: EventRow[]; key?: string };
}

/** Conector do Muse: o agente pessoal da Meta cadastra prospects no OxySDR e lê os resultados (sem enviar mensagens). */
export function MuseConnectorCard() {
  const { toast } = useApp();
  const [keys, setKeys] = useState<KeyRow[] | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<KeyRow | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await call({ action: 'list' });
      setKeys(r.keys ?? []);
      setEvents(r.events ?? []);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
      setKeys([]);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const r = await call({ action: 'create', name: 'Muse' });
      setFresh(r.key ?? null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (k: KeyRow) => {
    try {
      await call({ action: 'revoke', id: k.id });
      toast('Chave revogada. O Muse perde o acesso na hora.');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const copy = (text: string, what: string) => {
    void navigator.clipboard.writeText(text).then(() => toast(`${what} copiado.`));
  };

  const active = (keys ?? []).filter((k) => !k.revoked_at);

  return (
    <section className="card px-5 py-5">
      <h2 className="flex items-center gap-2 text-[15px] font-extrabold"><Plug className="h-4 w-4" /> Muse (agente da Meta)</h2>
      <p className="mt-1 text-[13px] text-ink-faint">
        O Muse cadastra prospects no OxySDR (sem duplicar) e consulta leads, a fila de engajamento e os resultados da semana.
        Ele não envia mensagens, não apaga nada e não vê telefones nem conversas.
      </p>
      {error && <div className="mt-3"><ErrorBox>{error}</ErrorBox></div>}

      <div className="mt-4 grid gap-2 text-[13.5px]">
        <div>
          <span className="label">Endereço do conector (MCP)</span>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-line px-3 py-2 text-[12.5px]">{endpoint}</code>
            <button type="button" className="btn-outline" onClick={() => copy(endpoint, 'Endereço')}><Copy className="h-4 w-4" /> Copiar</button>
          </div>
        </div>
      </div>

      {fresh && (
        <div className="mt-4 rounded-xl border border-line bg-warn-soft px-4 py-3">
          <p className="text-[13.5px] font-bold">Copie a chave agora: ela não aparece de novo.</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-line bg-bg px-3 py-2 text-[12.5px]">{fresh}</code>
            <button type="button" className="btn-outline" onClick={() => copy(fresh, 'Chave')}><Copy className="h-4 w-4" /> Copiar</button>
          </div>
          <p className="mt-2 text-xs text-ink-faint">
            No Muse: Conectores → Adicionar conector personalizado → cole o endereço acima e, em autenticação, use “Bearer token” com esta chave.
          </p>
          <button type="button" className="btn-ghost mt-1 px-0 text-xs" onClick={() => setFresh(null)}>Já copiei</button>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary" onClick={create} disabled={busy || keys === null}>
          {busy ? <Spinner /> : <KeyRound className="h-4 w-4" />} {active.length ? 'Gerar outra chave' : 'Gerar chave do Muse'}
        </button>
        {keys === null && <Spinner />}
      </div>

      {!!keys?.length && (
        <ul className="mt-4 divide-y divide-line rounded-xl border border-line">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[13.5px]">
              <code className="text-[12.5px]">{k.prefix}…</code>
              <span className="text-ink-faint">
                criada {formatDateTime(k.created_at)} · {k.last_used_at ? `usada ${formatDateTime(k.last_used_at)}` : 'ainda não usada'}
              </span>
              {k.revoked_at ? (
                <span className="ml-auto text-xs text-ink-faint">Revogada</span>
              ) : (
                <button type="button" className="btn-ghost ml-auto text-bad" onClick={() => setRevoking(k)}>
                  <ShieldOff className="h-4 w-4" /> Revogar
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {!!events.length && (
        <>
          <h3 className="mt-5 text-[13.5px] font-bold">Últimas ações do Muse</h3>
          <ul className="mt-2 grid gap-1 text-[13px]">
            {events.map((e, i) => (
              <li key={i} className="flex gap-2">
                <span className="shrink-0 text-ink-faint">{formatDateTime(e.created_at)}</span>
                <span className={e.ok ? '' : 'text-bad'}>
                  {TOOL_LABEL[e.tool] ?? e.tool}
                  {e.summary ? `: ${e.summary}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {revoking && (
        <ConfirmDialog title="Revogar a chave do Muse?" confirmLabel="Revogar" onConfirm={() => void revoke(revoking)} onClose={() => setRevoking(null)}>
          O Muse deixa de acessar o OxySDR na hora. Os leads que ele já cadastrou continuam aqui.
        </ConfirmDialog>
      )}
    </section>
  );
}

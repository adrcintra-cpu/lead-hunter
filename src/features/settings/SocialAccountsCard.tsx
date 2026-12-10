import { useCallback, useEffect, useState } from 'react';
import { Linkedin, Instagram, Plus, Trash2 } from 'lucide-react';
import { useApp } from '@/store/AppStore';
import { supabase } from '@/lib/supabase';
import { ConfirmDialog, ErrorBox, Spinner } from '@/components/ui';

interface Account {
  id?: string;
  channel: 'instagram' | 'linkedin';
  label: string;
  profile_url: string | null;
  responsible: string | null;
  daily_comments: number;
  daily_invites: number;
  daily_messages: number;
  active: boolean;
  notes: string | null;
}

const EMPTY: Account = { channel: 'linkedin', label: '', profile_url: '', responsible: '', daily_comments: 10, daily_invites: 10, daily_messages: 10, active: true, notes: '' };

/**
 * Contas de Instagram e LinkedIn que o Muse opera. Sem senha aqui: cada pessoa conecta a própria conta
 * dentro do Muse (cofre de credenciais dele). O OxySDR guarda só a conta, o responsável e os limites diários.
 */
export function SocialAccountsCard() {
  const { toast } = useApp();
  const [rows, setRows] = useState<Account[] | null>(null);
  const [edit, setEdit] = useState<Account | null>(null);
  const [del, setDel] = useState<Account | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!supabase) return setRows([]);
    const { data, error: e } = await supabase.from('social_accounts').select('*').order('channel').order('label');
    if (e) {
      setError(/does not exist|schema cache/i.test(e.message) ? 'Falta aplicar a atualização do banco (contas sociais).' : e.message);
      setRows([]);
    } else setRows((data ?? []) as Account[]);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!supabase || !edit) return;
    if (!edit.label.trim()) return setError('Dê um nome para a conta, por exemplo "LinkedIn do André".');
    setBusy(true);
    const row = {
      channel: edit.channel,
      label: edit.label.trim(),
      profile_url: edit.profile_url?.trim() || null,
      responsible: edit.responsible?.trim() || null,
      daily_comments: edit.daily_comments,
      daily_invites: edit.daily_invites,
      daily_messages: edit.daily_messages,
      active: edit.active,
      notes: edit.notes?.trim() || null,
      updated_at: new Date().toISOString(),
    };
    const { error: e } = edit.id ? await supabase.from('social_accounts').update(row).eq('id', edit.id) : await supabase.from('social_accounts').insert(row);
    setBusy(false);
    if (e) return setError(e.message);
    setEdit(null);
    setError(null);
    toast('Conta salva.');
    void load();
  };
  const remove = async (a: Account) => {
    if (!supabase || !a.id) return;
    const { error: e } = await supabase.from('social_accounts').delete().eq('id', a.id);
    if (e) return setError(e.message);
    toast('Conta removida.');
    void load();
  };

  const num = (k: 'daily_comments' | 'daily_invites' | 'daily_messages', label: string, max: number) => (
    <label className="grid gap-1 text-[13px]">
      <span className="label">{label}</span>
      <input
        type="number"
        min={0}
        max={max}
        className="input"
        value={edit?.[k] ?? 0}
        onChange={(e) => edit && setEdit({ ...edit, [k]: Math.max(0, Math.min(max, Number(e.target.value) || 0)) })}
      />
    </label>
  );

  return (
    <section className="card px-5 py-5">
      <h2 className="text-[15px] font-extrabold">Contas sociais (Muse)</h2>
      <p className="mt-1 text-[13px] text-ink-faint">
        Contas de Instagram e LinkedIn que o Muse usa para comentar, convidar e responder, com o limite por dia de cada uma.
        Login e senha não ficam aqui: cada pessoa conecta a própria conta dentro do Muse.
      </p>
      {error && <div className="mt-3"><ErrorBox>{error}</ErrorBox></div>}
      {rows === null ? (
        <div className="mt-4"><Spinner /></div>
      ) : (
        <ul className="mt-4 divide-y divide-line rounded-xl border border-line">
          {rows.length === 0 && <li className="px-4 py-3 text-[13.5px] text-ink-faint">Nenhuma conta ainda. Cadastre a primeira para o Muse saber quais usar.</li>}
          {rows.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[13.5px]">
              {a.channel === 'linkedin' ? <Linkedin className="h-4 w-4" /> : <Instagram className="h-4 w-4" />}
              <span className="font-semibold">{a.label}</span>
              <span className="text-ink-faint">
                {a.responsible ? `${a.responsible} · ` : ''}por dia: {a.daily_comments} comentários, {a.daily_invites} convites, {a.daily_messages} mensagens
                {a.active ? '' : ' · pausada'}
              </span>
              <span className="ml-auto flex gap-1">
                <button type="button" className="btn-ghost" onClick={() => setEdit({ ...a })}>Editar</button>
                <button type="button" className="btn-ghost text-bad" onClick={() => setDel(a)} aria-label="Remover"><Trash2 className="h-4 w-4" /></button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {!edit && (
        <button type="button" className="btn-outline mt-3" onClick={() => setEdit({ ...EMPTY })}>
          <Plus className="h-4 w-4" /> Adicionar conta
        </button>
      )}

      {edit && (
        <div className="mt-4 grid gap-3 rounded-xl border border-line p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-[13px]">
              <span className="label">Rede</span>
              <select className="input" value={edit.channel} onChange={(e) => setEdit({ ...edit, channel: e.target.value as Account['channel'] })}>
                <option value="linkedin">LinkedIn</option>
                <option value="instagram">Instagram</option>
              </select>
            </label>
            <label className="grid gap-1 text-[13px]">
              <span className="label">Nome da conta</span>
              <input className="input" value={edit.label} placeholder="LinkedIn do André" onChange={(e) => setEdit({ ...edit, label: e.target.value })} />
            </label>
            <label className="grid gap-1 text-[13px]">
              <span className="label">Link do perfil</span>
              <input className="input" value={edit.profile_url ?? ''} placeholder="https://www.linkedin.com/in/..." onChange={(e) => setEdit({ ...edit, profile_url: e.target.value })} />
            </label>
            <label className="grid gap-1 text-[13px]">
              <span className="label">Responsável</span>
              <input className="input" value={edit.responsible ?? ''} placeholder="Nome de quem é a conta" onChange={(e) => setEdit({ ...edit, responsible: e.target.value })} />
            </label>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {num('daily_comments', 'Comentários por dia', 60)}
            {num('daily_invites', edit.channel === 'linkedin' ? 'Convites por dia' : 'Follows por dia', 40)}
            {num('daily_messages', 'Mensagens por dia', 60)}
          </div>
          <label className="grid gap-1 text-[13px]">
            <span className="label">Orientações para o Muse (opcional)</span>
            <input className="input" value={edit.notes ?? ''} placeholder="Ex.: só segmento industrial; não comentar aos fins de semana" onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
          </label>
          <label className="flex items-center gap-2 text-[13.5px]">
            <input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> Conta ativa para o Muse
          </label>
          <p className="text-xs text-ink-faint">LinkedIn costuma restringir contas pessoais com mais de 20 convites por dia; comece com 10.</p>
          <div className="flex gap-2">
            <button type="button" className="btn-primary" onClick={save} disabled={busy}>{busy ? <Spinner /> : null} Salvar conta</button>
            <button type="button" className="btn-ghost" onClick={() => setEdit(null)}>Cancelar</button>
          </div>
        </div>
      )}

      {del && (
        <ConfirmDialog title={`Remover "${del.label}"?`} confirmLabel="Remover" onConfirm={() => void remove(del)} onClose={() => setDel(null)}>
          O Muse deixa de usar esta conta. O histórico de engajamento continua no OxySDR.
        </ConfirmDialog>
      )}
    </section>
  );
}

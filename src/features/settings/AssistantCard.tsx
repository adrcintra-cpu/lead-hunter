import { useEffect, useRef, useState } from 'react';
import { Bot, Play, Plus, Square, X } from 'lucide-react';
import { useApp } from '@/store/AppStore';
import { ConfirmDialog, ErrorBox, Spinner, cx } from '@/components/ui';
import { DEFAULT_ASSISTANT, DEFAULT_PREFS, VOICES, loadAssistant, resetAssistant, saveAssistant, savePrefs, type AssistantPrefs, type AssistantSettings } from '@/services/assistant/assistantSettings';
import { whatsappClient, whatsappQrAvailable } from '@/lib/whatsappClient';
import { useWhatsAppConnection } from '@/services/whatsapp/useWhatsAppConnection';

type Tab = 'persona' | 'knowledge' | 'playbooks';

const TABS: { id: Tab; label: string; hint: string; rows: number }[] = [
  { id: 'persona', label: 'Persona', hint: 'Só comportamento: como o assistente conversa, o que procura entender e quando convida para a conversa. Muda raramente.', rows: 16 },
  { id: 'knowledge', label: 'Base de conhecimento', hint: 'Tudo sobre a empresa: quem somos, serviços, perguntas frequentes, objeções, processo comercial. Atualize sempre que a empresa evoluir. A IA nunca recomenda o que não estiver aqui.', rows: 18 },
  { id: 'playbooks', label: 'Playbooks', hint: 'Raciocínio por tipo de pedido: o que perguntar, o que considerar e quando passar para um especialista.', rows: 16 },
];

/** Configurações → Assistente de IA: persona, base de conhecimento e playbooks usados na resposta sugerida. */
export function AssistantCard() {
  const { toast } = useApp();
  const [s, setS] = useState<AssistantSettings | null>(null);
  const [prefs, setPrefs] = useState<AssistantPrefs>(DEFAULT_PREFS);
  const [prefsAvailable, setPrefsAvailable] = useState(true);
  const [stt, setStt] = useState<{ state: 'idle' | 'loading' | 'ok' | 'fail'; msg: string }>({ state: 'idle', msg: '' });
  const testStt = async () => {
    setStt({ state: 'loading', msg: '' });
    try {
      const r = await whatsappClient.sttTest();
      setStt(r.ok ? { state: 'ok', msg: `Funcionando. Ouvi: “${r.text}”` } : { state: 'fail', msg: `Não está funcionando: ${r.reason}.${r.detail ? ` (${r.detail})` : ''}` });
    } catch (e) {
      setStt({ state: 'fail', msg: `Não consegui falar com o serviço do WhatsApp: ${e instanceof Error ? e.message : String(e)}` });
    }
  };
  const conn = useWhatsAppConnection();
  const [ownerDraft, setOwnerDraft] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  const [available, setAvailable] = useState(true);
  const [tab, setTab] = useState<Tab>('persona');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const [preview, setPreview] = useState<'idle' | 'loading' | 'playing'>('idle');
  const player = useRef<HTMLAudioElement | null>(null);

  function stopPreview() {
    player.current?.pause();
    player.current = null;
    setPreview('idle');
  }

  async function playPreview() {
    if (preview === 'loading') return;
    if (preview === 'playing') return stopPreview();
    setPreview('loading');
    try {
      const url = await whatsappClient.voicePreview(prefs.voice, s?.name || 'BEELIE');
      const audio = new Audio(url);
      player.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        if (player.current === audio) stopPreview();
      };
      await audio.play();
      setPreview('playing');
    } catch (e) {
      setPreview('idle');
      toast(e instanceof Error ? e.message : 'Não foi possível tocar a amostra.', 'error');
    }
  }

  useEffect(() => () => player.current?.pause(), []);

  const reload = () =>
    loadAssistant()
      .then((r) => {
        setS(r.settings);
        setPrefs(r.prefs);
        setPrefsAvailable(r.prefsAvailable);
        setCustom(r.custom);
        setAvailable(r.available);
      })
      .catch(() => setS(DEFAULT_ASSISTANT));

  useEffect(() => {
    void reload();
  }, []);

  async function save() {
    if (!s) return;
    setBusy(true);
    setError('');
    try {
      await saveAssistant(s, prefsAvailable ? prefs : undefined);
      setCustom(true);
      toast('Assistente salvo. As próximas respostas sugeridas já usam este texto.', 'success');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível salvar.');
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    try {
      await resetAssistant();
      await reload();
      setCustom(false);
      toast('Texto padrão da OXYCOM restaurado.');
    } finally {
      setBusy(false);
    }
  }

  async function updatePrefs(next: AssistantPrefs) {
    if (!s) return;
    const prev = prefs;
    setPrefs(next);
    try {
      await savePrefs(s, next, custom);
      toast(
        next.autoReply !== prev.autoReply
          ? next.autoReply
            ? `O ${s.name || 'assistente'} vai responder sozinho.`
            : `Respostas automáticas desligadas: o ${s.name || 'assistente'} só sugere.`
          : next.answerUnknown !== prev.answerUnknown
            ? next.answerUnknown
              ? `O ${s.name || 'assistente'} vai atender quem chamar pedindo um serviço.`
              : `O ${s.name || 'assistente'} volta a falar só com leads.`
            : 'Preferência salva.',
        'success',
      );
    } catch (e) {
      setPrefs(prev);
      toast(e instanceof Error ? e.message : 'Não foi possível salvar.', 'error');
    }
  }

  const current = TABS.find((t) => t.id === tab)!;

  return (
    <section className="card px-5 py-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-[15px] font-extrabold"><Bot className="h-4 w-4" /> Assistente de IA</h2>
          <p className="mt-1 text-[13px] text-ink-faint">
            Quando um lead responde, o assistente escreve a próxima mensagem seguindo este texto.
          </p>
        </div>
        <span className={cx('rounded-md px-2 py-1 text-xs font-bold', custom ? 'bg-accent-soft text-accent-strong' : 'bg-muted text-ink-soft')}>
          {custom ? 'Personalizado' : 'Padrão OXYCOM'}
        </span>
      </div>

      {!available && (
        <div className="mt-3">
          <ErrorBox>Falta aplicar a migration do assistente no banco (npx supabase db push). Até lá, a IA usa o texto padrão.</ErrorBox>
        </div>
      )}

      {!s ? (
        <div className="mt-4 flex items-center gap-2 text-[13px] text-ink-faint"><Spinner /> Carregando…</div>
      ) : (
        <>
          <div className="mt-4 rounded-xl border border-line p-4">
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 accent-[rgb(var(--accent))]"
                checked={prefs.autoReply}
                disabled={!prefsAvailable}
                onChange={(e) => void updatePrefs({ ...prefs, autoReply: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-bold">O {s.name || 'assistente'} conversa sozinho no WhatsApp conectado</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-ink-faint">
                  Quando o lead responde, ele responde em cerca de 10 a 25 segundos, buscando entender o cenário e marcar uma conversa com você. Responde das 8h às 21h, todos os dias (ou no horário de Envio das campanhas, se for mais amplo), no máximo 15 vezes por lead em 24 h, e para se você escrever para o lead pelo celular. Pedido de reunião, proposta ou preço vira tarefa para você. Desligado: ele só sugere e você envia.
                </span>
              </span>
            </label>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <div className="w-full min-w-0 sm:w-auto">
                <label htmlFor="as-voice" className="label">Voz (quando o lead pede áudio)</label>
                <div className="flex items-center gap-2">
                  <select
                    id="as-voice"
                    className="input w-auto min-w-0 flex-1 sm:flex-none"
                    value={prefs.voice}
                    disabled={!prefsAvailable}
                    onChange={(e) => {
                      stopPreview();
                      void updatePrefs({ ...prefs, voice: e.target.value });
                    }}
                  >
                    {VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  </select>
                  {whatsappQrAvailable && (
                    <button
                      type="button"
                      className="btn-outline min-h-[40px] px-3"
                      onClick={() => void playPreview()}
                      disabled={conn?.audio === false}
                      title={conn?.audio === false ? 'Configure OPENAI_API_KEY no Railway para ouvir as vozes.' : 'Ouvir uma frase nesta voz'}
                    >
                      {preview === 'loading' ? <Spinner /> : preview === 'playing' ? <Square className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      {preview === 'playing' ? 'Parar' : 'Ouvir'}
                    </button>
                  )}
                </div>
              </div>
            </div>
            <p className="mt-2 text-xs text-ink-faint">O {s.name || 'assistente'} sempre digita. Só responde com voz quando o lead pede (“manda um áudio”, “fala por áudio”), e na mensagem seguinte volta a digitar. Áudio recebido do lead é entendido e respondido por escrito. Se a voz falhar, a resposta sai em texto.</p>
            {whatsappQrAvailable && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button type="button" className="btn-outline min-h-[40px] px-3" onClick={() => void testStt()} disabled={stt.state === 'loading'}>
                  {stt.state === 'loading' ? <Spinner /> : <Play className="h-4 w-4" />} Testar se o {s.name || 'assistente'} entende áudio
                </button>
                {stt.msg ? <span className={cx('text-xs', stt.state === 'ok' ? 'text-good' : 'text-warn')}>{stt.msg}</span> : null}
              </div>
            )}
            {whatsappQrAvailable && conn && conn.audio === false && (
              <p className="mt-2 text-xs text-warn">A voz da IA ainda não está configurada no servidor: adicione OPENAI_API_KEY nas variáveis do Railway. Até lá, quando o lead pedir áudio, a resposta sai em texto.</p>
            )}
            <label className="mt-4 flex items-start gap-3 border-t border-line pt-4">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 accent-[rgb(var(--accent))]"
                checked={!!prefs.answerUnknown}
                disabled={!prefsAvailable || prefs.answerUnknown === undefined}
                onChange={(e) => void updatePrefs({ ...prefs, answerUnknown: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-bold">Atender quem chama sem ser lead</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-ink-faint">
                  Quando um número que não é lead escreve pedindo orçamento, preço ou um serviço, o {s.name || 'assistente'} cria o lead e responde. Contatos salvos na agenda do WhatsApp, números para quem você já escreveu, grupos, áudios e números de fora do Brasil são ignorados, e conversa pessoal não é gravada. Até 30 leads novos por dia. Como ele ainda pode confundir alguma mensagem pessoal, deixe desligado se o número for muito usado para assuntos pessoais.
                </span>
                {prefs.answerUnknown === undefined && prefsAvailable && (
                  <span className="mt-1 block text-xs text-warn">Falta aplicar a migration desta opção (npx supabase db push).</span>
                )}
              </span>
            </label>
            {prefs.menuMode !== undefined && (
              <div className="mt-4 border-t border-line pt-4">
                <span className="block text-sm font-bold">Menus de atendimento automático</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-ink-faint">
                  Quando a empresa responde com um robô (“1 - Vendas, 2 - Compras…”), o {s.name || 'assistente'} escolhe a opção que leva ao marketing ou comercial, responde só o que o menu pede e, ao chegar numa pessoa, se apresenta como assistente virtual e pergunta pelo responsável. Nunca informa CPF/CNPJ nem se passa por cliente; sem rota, para e cria uma tarefa.
                </span>
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  <div className="min-w-0">
                    <label htmlFor="as-menu-mode" className="label">Modo</label>
                    <select
                      id="as-menu-mode"
                      className="input w-auto min-w-0"
                      value={prefs.menuMode}
                      disabled={!prefsAvailable}
                      onChange={(e) => void updatePrefs({ ...prefs, menuMode: e.target.value as AssistantPrefs['menuMode'] })}
                    >
                      <option value="automatico">Automático — navega sozinho</option>
                      <option value="supervisionado">Supervisionado — sugere e espera você</option>
                      <option value="desligado">Desligado — só avisa você</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="as-menu-steps" className="label">Máximo de etapas</label>
                    <select
                      id="as-menu-steps"
                      className="input w-auto"
                      value={prefs.menuMaxSteps ?? 5}
                      disabled={!prefsAvailable || prefs.menuMode === 'desligado'}
                      onChange={(e) => void updatePrefs({ ...prefs, menuMaxSteps: Number(e.target.value) })}
                    >
                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </div>
                </div>
              </div>
            )}
            <OwnerChannel
              prefs={prefs}
              draft={ownerDraft}
              setDraft={setOwnerDraft}
              botPhone={conn?.phone ?? null}
              name={s.name || 'BEELIE'}
              available={prefsAvailable}
              onSave={(next) => void updatePrefs({ ...prefs, ...next })}
            />
            {!prefsAvailable && <p className="mt-2 text-xs text-warn">Falta aplicar a migration da conversa automática (npx supabase db push). Até lá, vale o padrão: o {s.name || 'assistente'} responde sozinho, em texto.</p>}
          </div>

          <div className="mt-4 max-w-xs">
            <label htmlFor="as-name" className="label">Nome do assistente</label>
            <input id="as-name" className="input" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} />
            <p className="mt-1 text-xs text-ink-faint">Se perguntarem se é robô, ele se apresenta com esse nome e diz que você continua a conversa.</p>
          </div>

          <div role="tablist" aria-label="Partes do assistente" className="mt-4 flex flex-wrap gap-1 border-b border-line">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={cx('-mb-px border-b-2 px-3 py-2 text-[13px] font-bold', tab === t.id ? 'border-accent text-ink' : 'border-transparent text-ink-faint hover:text-ink')}
              >
                {t.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-ink-faint">{current.hint}</p>
          <label htmlFor={`as-${tab}`} className="sr-only">{current.label}</label>
          <textarea
            id={`as-${tab}`}
            rows={current.rows}
            className="input mt-2 py-2.5 font-mono text-[12.5px] leading-relaxed"
            value={s[tab]}
            onChange={(e) => setS({ ...s, [tab]: e.target.value })}
          />
          <p className="mt-1 text-right text-[11px] text-ink-faint">{s[tab].length.toLocaleString('pt-BR')} caracteres</p>

          {error && <div className="mt-2"><ErrorBox>{error}</ErrorBox></div>}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="btn-primary" onClick={save} disabled={busy}>{busy && <Spinner />} Salvar assistente</button>
            {custom && <button type="button" className="btn-ghost" onClick={() => setConfirmReset(true)} disabled={busy}>Restaurar padrão</button>}
          </div>
        </>
      )}

      {confirmReset && (
        <ConfirmDialog title="Restaurar o texto padrão?" confirmLabel="Restaurar" onClose={() => setConfirmReset(false)} onConfirm={() => void reset()}>
          O seu texto da persona, da base de conhecimento e dos playbooks será substituído pelo padrão da OXYCOM.
        </ConfirmDialog>
      )}
    </section>
  );
}

const onlyDigits = (v: string) => v.replace(/\D/g, '');
/** DDD + últimos 8 dígitos (compara com ou sem 55 e o 9 extra). */
const phoneKey = (v: string) => {
  let d = onlyDigits(v);
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  return d.length === 10 || d.length === 11 ? `${d.slice(0, 2)}${d.slice(-8)}` : null;
};

const splitPhones = (raw: string | undefined) => (raw ?? '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);

/** Seu WhatsApp pessoal conversando com o BEELIE: avisos, resumo diário e contatos para prospectar. */
function OwnerChannel({
  prefs,
  draft,
  setDraft,
  botPhone,
  name,
  available,
  onSave,
}: {
  prefs: AssistantPrefs;
  draft: string | null;
  setDraft: (v: string | null) => void;
  botPhone: string | null;
  name: string;
  available: boolean;
  onSave: (next: Partial<AssistantPrefs>) => void;
}) {
  const missing = prefs.ownerWhatsapp === undefined;
  // Vários números separados por vírgula; o primeiro é o seu (recebe avisos e o resumo).
  const saved = splitPhones(prefs.ownerWhatsapp);
  const principal = saved[0] ?? '';
  const extras = saved.slice(1);
  const value = draft ?? principal;
  const key = phoneKey(value);
  const botKey = botPhone ? phoneKey(botPhone) : null;
  const sameAsBot = !!key && key === botKey;
  const invalid = value.trim() !== '' && !key;
  const [extra, setExtra] = useState('');
  const extraKey = phoneKey(extra);
  const extraError =
    extra.trim() === '' ? '' :
    !extraKey ? 'Número com DDD, ex.: (19) 99999-0000.' :
    extraKey === botKey ? `Este é o número do ${name}.` :
    [principal, ...extras].some((p) => phoneKey(p) === extraKey) ? 'Este número já está na lista.' :
    extras.length >= 9 ? 'Máximo de 10 números.' : '';
  const save = (list: string[]) => {
    const next = list.map((x) => x.trim()).filter(Boolean).join(', ');
    // Primeira vez: já liga os avisos e o resumo às 18h (dá para mudar ao lado).
    if (next !== (prefs.ownerWhatsapp ?? '')) onSave({ ownerWhatsapp: next, ...(!prefs.ownerWhatsapp ? { ownerAlerts: true, ownerReportHour: prefs.ownerReportHour ?? 18 } : {}) });
  };
  const commit = () => {
    if (draft === null) return;
    if (invalid || sameAsBot) return;
    // Sem o principal, o primeiro extra assume o lugar dele.
    save([draft, ...extras]);
    setDraft(null);
  };
  const addExtra = () => {
    if (!extraKey || extraError || !key) return;
    save([principal, ...extras, extra]);
    setExtra('');
  };
  const on = !!phoneKey(principal);
  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="text-sm font-bold">Falar com o {name} pelo seu WhatsApp</div>
      <p className="mt-0.5 text-xs leading-relaxed text-ink-faint">
        Do seu número pessoal você recebe avisos de lead em potencial e o resumo do dia, pede “relatório” quando quiser e passa contatos para ele cadastrar e prospectar
        (cartão do contato, print de cartão de visita ou “nome, empresa, telefone”). Só os números abaixo são tratados como você; os avisos e o resumo vão para o principal.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-1">
          <label htmlFor="owner-wa" className="label">Seu WhatsApp principal (com DDD)</label>
          <input
            id="owner-wa"
            className="input"
            inputMode="tel"
            placeholder="Ex.: (19) 99999-0000"
            value={value}
            disabled={!available || missing}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
            }}
          />
          {invalid && <p className="mt-1 text-xs text-warn">Número com DDD, ex.: (19) 99999-0000.</p>}
          {sameAsBot && <p className="mt-1 text-xs text-warn">Este é o número do {name}. Use o seu número pessoal.</p>}
        </div>
        <div>
          <label htmlFor="owner-report" className="label">Resumo do dia (dias úteis)</label>
          <select
            id="owner-report"
            className="input"
            disabled={!available || missing || !on}
            value={prefs.ownerReportHour ?? ''}
            onChange={(e) => onSave({ ownerReportHour: e.target.value === '' ? null : Number(e.target.value) })}
          >
            <option value="">Não enviar</option>
            {Array.from({ length: 14 }, (_, i) => i + 7).map((h) => (
              <option key={h} value={h}>às {String(h).padStart(2, '0')}h</option>
            ))}
          </select>
        </div>
        <label className="flex items-center gap-2 self-end pb-2 text-[13px]">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[rgb(var(--accent))]"
            disabled={!available || missing || !on}
            checked={prefs.ownerAlerts !== false}
            onChange={(e) => onSave({ ownerAlerts: e.target.checked })}
          />
          Avisar lead em potencial
        </label>
      </div>
      {on && (
        <div className="mt-3">
          <div className="label">Outros números liberados</div>
          <p className="text-xs text-ink-faint">Pessoas de confiança que também podem conversar com o {name}, pedir relatório e passar contatos. Cada número tem a própria conversa.</p>
          {extras.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {extras.map((p) => (
                <li key={p} className="flex items-center gap-1 rounded-lg border border-line bg-subtle py-1 pl-2.5 pr-1 text-[13px]">
                  {p}
                  <button
                    type="button"
                    className="btn-ghost min-h-[26px] px-1.5"
                    aria-label={`Remover ${p}`}
                    disabled={!available}
                    onClick={() => save([principal, ...extras.filter((x) => x !== p)])}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2 flex max-w-md gap-2">
            <label htmlFor="owner-wa-extra" className="sr-only">Adicionar número</label>
            <input
              id="owner-wa-extra"
              className="input"
              inputMode="tel"
              placeholder="Ex.: (19) 98888-0000"
              value={extra}
              disabled={!available}
              onChange={(e) => setExtra(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addExtra();
                }
              }}
            />
            <button type="button" className="btn-outline shrink-0" disabled={!available || !extraKey || !!extraError} onClick={addExtra}>
              <Plus className="h-4 w-4" /> Adicionar
            </button>
          </div>
          {extraError && <p className="mt-1 text-xs text-warn">{extraError}</p>}
        </div>
      )}
      {missing && available && <p className="mt-2 text-xs text-warn">Falta aplicar a migration desta opção (npx supabase db push).</p>}
      {on && <p className="mt-2 text-xs text-good">Ligado. Mande um “oi” do seu WhatsApp para o número do {name} para testar.</p>}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useApp, useService } from '@/store/AppStore';
import { cx } from '@/components/ui';
import { sdrName } from '@/services/assistant/assistantSettings';
import { BEELIE_STAGES, TEMPERATURE_LABEL, type BeelieStage, type Temperature } from '../../../supabase/functions/_shared/automation/beelie.ts';

/** Nome do assistente cadastrado nas configurações (Beelie é só o padrão). */
export function useAssistantName() {
  const [name, setName] = useState('Assistente');
  useEffect(() => {
    let vivo = true;
    void sdrName().then((n) => vivo && setName(n)).catch(() => undefined);
    return () => { vivo = false; };
  }, []);
  return name;
}

const TEMPS: Temperature[] = ['frio', 'morno', 'quente'];
const STAGES = BEELIE_STAGES.filter((x) => x.id !== 'reuniao');

/** "O <assistente> errou?": a pessoa diz a classificação certa e, se quiser, o porquê. */
export function CorrectBeelie({ leadId, stage, temperature, nome }: { leadId: string; stage: BeelieStage; temperature: Temperature; nome: string }) {
  const service = useService();
  const { toast } = useApp();
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<BeelieStage>(stage);
  const [temp, setTemp] = useState<Temperature>(temperature);
  const [reason, setReason] = useState('');
  if (!open)
    return (
      <button type="button" className="font-semibold text-accent hover:underline" onClick={() => { setSt(stage); setTemp(temperature); setOpen(true); }}>
        O {nome} errou?
      </button>
    );
  const same = st === stage && temp === temperature;
  return (
    <form
      className="mt-1 flex w-full flex-col gap-2 rounded-lg border border-line bg-surface p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (same) return;
        service.correctBeelie(leadId, { stage: st, temperature: temp }, reason);
        setOpen(false);
        setReason('');
        toast(`Correção salva. O ${nome} vai usar isso como exemplo.`, 'success');
      }}
    >
      <div className="text-xs font-bold text-ink-soft">Qual era a classificação certa?</div>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Temperatura certa">
        {TEMPS.map((t) => (
          <button key={t} type="button" role="radio" aria-checked={temp === t} onClick={() => setTemp(t)}
            className={cx('min-h-[30px] rounded-md border px-2.5 text-xs font-semibold', temp === t ? 'border-accent bg-accent-soft text-ink' : 'border-line text-ink-faint')}>
            Lead {TEMPERATURE_LABEL[t].toLowerCase()}
          </button>
        ))}
      </div>
      <label className="flex flex-col gap-1 text-xs text-ink-faint">
        Estágio da conversa
        <select className="input min-h-[34px] text-sm" value={st} onChange={(e) => { const v = e.target.value as BeelieStage; setSt(v); if (v === 'encerrado') setTemp('frio'); }}>
          {STAGES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-faint">
        Por quê? (opcional, ajuda o {nome} a entender)
        <input className="input min-h-[34px] text-sm" placeholder="Ex.: só respondeu por educação, não citou problema" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
      </label>
      <div className="flex gap-1.5">
        <button type="submit" className="btn-primary min-h-[34px] px-3 text-xs" disabled={same}>Salvar correção</button>
        <button type="button" className="btn-outline min-h-[34px] px-3 text-xs" onClick={() => setOpen(false)}>Cancelar</button>
      </div>
    </form>
  );
}

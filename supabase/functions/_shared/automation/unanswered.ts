// Resposta sem réplica: lead respondeu e ninguém (Beelie nem equipe) respondeu em 1 hora.
// Cria UMA tarefa urgente "URGENTE: Responder <lead>" para o mesmo dia. Robô e ausência não contam.

import { looksAutomated } from './replies.ts';

// deno-lint-ignore no-explicit-any
type Db = any;
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const CLOSED = ['nao_interessado', 'descartado', 'cliente'];

/** Só vira tarefa o que é ponto de decisão humana: lead quente, preço/proposta, reunião ou pedido de pessoa. */
const DECISION = ['orcamento', 'reuniao', 'interessado'];
const NEEDS_PERSON = ['passar_para_vendedor', 'confirmar_conversa'];
const hourOf = (iso: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date(iso)));

export async function flagUnanswered(db: Db): Promise<number> {
  const now = Date.now();
  const h = hourOf(new Date().toISOString());
  if (h < 9 || h >= 22) return 0; // fora do horário o BEELIE responde de manhã (resposta adiada)
  const { data: inb } = await db
    .from('inbound_messages')
    .select('id, owner_id, lead_id, channel, body, received_at, classification')
    .lte('received_at', new Date(now - 60 * 60_000).toISOString())
    .gte('received_at', new Date(now - 24 * 3600_000).toISOString())
    .order('received_at', { ascending: false })
    .limit(300);
  const latest = new Map<string, Row>();
  for (const m of (inb ?? []) as Row[]) if (m.lead_id && !latest.has(m.lead_id)) latest.set(m.lead_id, m);
  let created = 0;
  for (const m of latest.values()) {
    if (m.classification === 'ausente' || looksAutomated(String(m.body ?? ''))) continue;
    // Chegou fora do horário: a resposta sai sozinha quando abre (não é "sem réplica").
    const rh = hourOf(m.received_at);
    if (rh < 8 || rh >= 21) continue;
    // Robô falando com robô: se qualquer mensagem recente do lead é automática, não há pessoa esperando.
    const { data: recent } = await db.from('inbound_messages').select('body').eq('lead_id', m.lead_id).gte('received_at', new Date(now - 24 * 3600_000).toISOString()).limit(20);
    if (((recent ?? []) as Row[]).some((r) => looksAutomated(String(r.body ?? '')))) continue;
    // Só ponto de decisão humana; abertura e qualificação são conversa do BEELIE.
    const { data: cls } = await db.from('lead_activities').select('payload').eq('lead_id', m.lead_id).eq('type', 'reply_classified').order('created_at', { ascending: false }).limit(1);
    const category = String(cls?.[0]?.payload?.category ?? '');
    const { data: sug } = await db.from('lead_activities').select('payload').eq('lead_id', m.lead_id).eq('payload->>kind', 'reply_suggestion').order('created_at', { ascending: false }).limit(1);
    const intent = String(sug?.[0]?.payload?.intent ?? '');
    if (!DECISION.includes(category) && !NEEDS_PERSON.includes(intent)) continue;
    // Chegou outra mensagem do lead depois (mais nova que 1 h): a vez é dessa; a rotina olha de novo depois.
    const { data: newer } = await db.from('inbound_messages').select('id').eq('lead_id', m.lead_id).gt('received_at', m.received_at).limit(1);
    if (newer?.length) continue;
    const { data: replied } = await db.from('messages').select('id').eq('lead_id', m.lead_id).gt('sent_at', m.received_at).limit(1);
    if (replied?.length) continue;
    const { data: lead } = await db.from('leads').select('id, stage, owner_name, companies(legal_name, trade_name)').eq('id', m.lead_id).maybeSingle();
    if (!lead || CLOSED.includes(lead.stage)) continue;
    const { data: open } = await db.from('tasks').select('id').eq('lead_id', m.lead_id).eq('status', 'aberta').ilike('title', 'URGENTE: Responder%').limit(1);
    if (open?.length) continue;
    const name = lead.companies?.trade_name || lead.companies?.legal_name || 'lead';
    const canal = m.channel === 'email' ? 'e-mail' : m.channel === 'whatsapp' ? 'WhatsApp' : m.channel;
    const quando = new Date(m.received_at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
    const { error } = await db.from('tasks').insert({
      owner_id: m.owner_id,
      lead_id: m.lead_id,
      title: `URGENTE: Responder ${name}`,
      description: `Respondeu pelo ${canal} às ${quando} e está sem réplica há mais de 1 hora: "${String(m.body ?? '').slice(0, 200)}"`,
      due_at: new Date().toISOString(),
      status: 'aberta',
      source: 'resposta',
      owner_name: lead.owner_name ?? null,
    });
    if (!error) {
      created++;
      await db.from('lead_activities').insert({
        owner_id: m.owner_id,
        lead_id: m.lead_id,
        type: 'task_created',
        description: 'Resposta sem réplica há mais de 1 hora: tarefa urgente criada.',
        payload: { kind: 'unanswered_alert', inboundId: m.id },
        actor_id: null,
      });
    }
  }
  return created;
}

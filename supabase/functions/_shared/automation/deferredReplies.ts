// Resposta que chegou fora do horário (21h–8h): o BEELIE já deixou a resposta pronta; aqui ela é enviada
// sozinha quando o horário abre, sem tarefa para você. Se o lead escreveu de novo depois, a mais nova vale.

import { queueQrSend, qrServiceConfigured } from './engine.ts';
import { toE164Digits } from '../channels/metaWhatsapp.ts';

// deno-lint-ignore no-explicit-any
type Db = any;
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const hourSP = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date()));

export async function sendDeferredReplies(db: Db): Promise<number> {
  const h = hourSP();
  if (h < 8 || h >= 21 || !qrServiceConfigured()) return 0;
  const { data: acts } = await db
    .from('lead_activities')
    .select('owner_id, lead_id, payload, created_at')
    .eq('payload->>reason', 'fora_do_horario')
    .eq('payload->>deferred', 'true')
    .gte('created_at', new Date(Date.now() - 16 * 3600_000).toISOString())
    .order('created_at', { ascending: false })
    .limit(50);
  const latest = new Map<string, Row>();
  for (const a of (acts ?? []) as Row[]) if (!latest.has(a.lead_id)) latest.set(a.lead_id, a);
  let sent = 0;
  for (const a of latest.values()) {
    const messageId = String(a.payload?.messageId ?? '');
    if (!messageId) continue;
    // Já respondido por alguém, ou o BEELIE já respondeu outra mensagem depois.
    const { data: after } = await db.from('messages').select('id').eq('lead_id', a.lead_id).gt('sent_at', a.created_at).limit(1);
    if (after?.length) continue;
    const { data: msg } = await db.from('messages').select('id, status, final_content, channel').eq('id', messageId).maybeSingle();
    if (!msg || msg.status !== 'draft' || msg.channel !== 'whatsapp' || !String(msg.final_content ?? '').trim()) continue;
    const { data: lead } = await db.from('leads').select('stage, companies(whatsapp)').eq('id', a.lead_id).maybeSingle();
    if (!lead || ['nao_interessado', 'descartado'].includes(lead.stage)) continue;
    const phone = toE164Digits(lead.companies?.whatsapp ?? '');
    if (!phone) continue;
    const { data: claimed } = await db.from('messages').update({ status: 'queued', provider: 'whatsapp_qr' }).eq('id', msg.id).eq('status', 'draft').select('id').maybeSingle();
    if (!claimed) continue;
    // Responde pelo mesmo número em que o lead escreveu.
    const { data: lastIn } = await db.from('inbound_messages').select('wa_slot').eq('lead_id', a.lead_id).order('received_at', { ascending: false }).limit(1);
    const ok = await queueQrSend({ ownerId: a.owner_id, leadId: a.lead_id, messageId: msg.id, phone, text: String(msg.final_content), slot: lastIn?.[0]?.wa_slot ?? null });
    if (!ok) {
      await db.from('messages').update({ status: 'draft' }).eq('id', msg.id).eq('status', 'queued');
      continue;
    }
    sent++;
    await db.from('lead_activities').insert({
      owner_id: a.owner_id,
      lead_id: a.lead_id,
      type: 'lead_updated',
      description: 'O BEELIE respondeu a mensagem que chegou fora do horário, assim que o horário abriu.',
      payload: { kind: 'deferred_reply', messageId: msg.id },
      actor_id: null,
    });
  }
  return sent;
}

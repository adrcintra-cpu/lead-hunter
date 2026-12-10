// Revisão única (10/12/2026) dos leads em "interessado": reclassifica pela conversa com as regras novas
// (robô ≠ interesse, pedido de apresentação ≠ orçamento, sem nome inventado, recusa educada fecha) e troca
// o próximo passo genérico por um específico e datado. Nada é apagado: cada correção vai para o histórico.
// Roda aos poucos pela rotina de 5 em 5 min; cada lead revisado recebe a marca e não é revisto.

import { hasClaude, logRun, runTask } from '../ai/claude.ts';
import { applyCorrection, readIntel } from './beelie.ts';
import { asksForPresentation, looksAutomated, looksRefusal } from './replies.ts';

// deno-lint-ignore no-explicit-any
type Db = any;
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const MARK = 'review_interessado_20261210';
const PER_RUN = 6;
const GENERIC = /^(ler a resposta e decidir|preparar e enviar o or[cç]amento\.?$|responder pessoalmente e propor uma conversa\.?$|enviar as informa[cç][oõ]es pedidas)/i;
const norm = (x: string) => x.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export async function reviewInterested(db: Db): Promise<number> {
  if (!hasClaude()) return 0;
  const { data: leads } = await db.from('leads').select('id, owner_id, stage, next_action, beelie, current_score, companies(legal_name, trade_name)').eq('stage', 'interessado').limit(200);
  let done = 0;
  for (const lead of (leads ?? []) as Row[]) {
    if (done >= PER_RUN) break;
    const { data: seen } = await db.from('lead_activities').select('id').eq('lead_id', lead.id).eq('payload->>kind', MARK).limit(1);
    if (seen?.length) continue;
    done++;
    try {
      await reviewOne(db, lead);
    } catch (e) {
      console.error('reviewInterested', lead.id, e instanceof Error ? e.message : String(e));
      await mark(db, lead, 'Revisão automática não concluída (erro); revisar à mão.', {});
    }
  }
  // "Falar com Gente": nome inventado (de "fale com a gente"). Conclui essas tarefas, com registro.
  const { data: fake } = await db.from('tasks').select('id, owner_id, lead_id, title').eq('status', 'aberta').ilike('title', 'Falar com Gente%').limit(50);
  for (const t of (fake ?? []) as Row[]) {
    await db.from('tasks').update({ status: 'concluida', done_at: new Date().toISOString() }).eq('id', t.id);
    if (t.lead_id) await log(db, t.owner_id, t.lead_id, `Tarefa "${t.title}" encerrada: o nome "Gente" não é uma pessoa (veio de "fale com a gente").`, { kind: 'fake_person_task' });
  }
  return done;
}

async function log(db: Db, ownerId: string, leadId: string, description: string, payload: Row) {
  await db.from('lead_activities').insert({ owner_id: ownerId, lead_id: leadId, type: 'lead_updated', description, payload, actor_id: null });
}
const mark = (db: Db, lead: Row, description: string, extra: Row) => log(db, lead.owner_id, lead.id, description, { kind: MARK, ...extra });

async function reviewOne(db: Db, lead: Row) {
  const name = lead.companies?.trade_name || lead.companies?.legal_name || 'lead';
  const [{ data: inb }, { data: sent }] = await Promise.all([
    db.from('inbound_messages').select('body, received_at').eq('lead_id', lead.id).order('received_at', { ascending: true }).limit(30),
    db.from('messages').select('final_content, sent_at').eq('lead_id', lead.id).not('sent_at', 'is', null).order('sent_at', { ascending: true }).limit(30),
  ]);
  const ins = ((inb ?? []) as Row[]).map((m) => ({ at: m.received_at, from: 'lead', text: String(m.body ?? '') }));
  if (!ins.length) return mark(db, lead, 'Revisão 10/12: sem resposta registrada; nada mudou.', {});
  const conv = [...ins, ...((sent ?? []) as Row[]).map((m) => ({ at: m.sent_at, from: 'beelie', text: String(m.final_content ?? '') }))].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const last = ins[ins.length - 1].text;
  const started = Date.now();
  const run = await runTask<Row>('classifyReply', {
    text: last,
    context: `Empresa ${name}, etapa atual: interessado`,
    conversation: conv.slice(-12, -1).map(({ from, text }) => ({ from, text: text.slice(0, 800) })),
  });
  await logRun(db, lead.owner_id, 'classifyReply', started, 'ok', run.usage);
  const ai = run.output;
  const allText = ins.map((m) => m.text).join('\n');
  const onlyBot = ins.every((m) => looksAutomated(m.text)) || ai.intent === 'resposta_automatica';
  const refused = ['nao_interessado', 'sem_contato'].includes(ai.category) || ai.stage === 'encerrado' || ins.some((m) => looksRefusal(m.text));
  const now = new Date().toISOString();
  const act = typeof ai.suggestedAction === 'string' && ai.suggestedAction.trim() && !GENERIC.test(ai.suggestedAction.trim()) ? ai.suggestedAction.trim().slice(0, 300) : null;
  const changes: string[] = [];
  const patch: Row = {};
  let to: { stage: string; temperature: string } | null = null;

  if (refused) {
    patch.stage = 'nao_interessado';
    patch.current_score = Math.min(Number(lead.current_score ?? 0), 25);
    patch.score_tier = 'baixa';
    patch.next_action = 'Agradecer e encerrar a prospecção. Não insistir.';
    patch.next_action_at = null;
    to = { stage: 'encerrado', temperature: 'frio' };
    changes.push('recusa educada: etapa não interessado');
  } else if (onlyBot) {
    patch.stage = 'respondeu';
    patch.next_action = act ?? 'Pedir o contato de uma pessoa do comercial (nome e WhatsApp) ou buscar por outro canal.';
    patch.next_action_at = now;
    to = { stage: 'identificacao', temperature: 'frio' };
    changes.push('só robô respondeu: etapa respondeu');
  } else if (GENERIC.test(String(lead.next_action ?? '')) || !lead.next_action) {
    if (act) {
      patch.next_action = act;
      patch.next_action_at = now;
      changes.push('próximo passo específico');
    }
  }
  const presentation = !refused && !onlyBot && (ai.category === 'informacoes' || asksForPresentation(last));
  if (Object.keys(patch).length) await db.from('leads').update(patch).eq('id', lead.id);
  if (to) {
    const cur = readIntel(lead.beelie, now);
    if (cur.stage !== to.stage || cur.temperature !== to.temperature) {
      const beelie = applyCorrection(lead.beelie, to as never, { leadText: last, reason: `Revisão 10/12: ${changes.join('; ')}.` }, now);
      await db.from('leads').update({ beelie }).eq('id', lead.id);
    }
  }
  // Tarefas que não fazem sentido com a leitura certa: concluídas com registro (não apagadas).
  const { data: tasks } = await db.from('tasks').select('id, title').eq('lead_id', lead.id).eq('status', 'aberta');
  for (const t of (tasks ?? []) as Row[]) {
    const title = String(t.title);
    const orc = /^enviar or[cç]amento/i.test(title) && (refused || onlyBot || presentation);
    const who = /^falar com (.+?)(\s*\(|$)/i.exec(title)?.[1]?.trim();
    const fakeWho = who && !norm(allText).includes(norm(who.split(' ')[0]));
    const closed = refused && /^(responder|agendar|enviar)/i.test(title);
    if (orc || fakeWho || closed) {
      await db.from('tasks').update({ status: 'concluida', done_at: now }).eq('id', t.id);
      changes.push(`tarefa "${title}" encerrada`);
    }
  }
  await mark(
    db,
    lead,
    changes.length ? `Revisão 10/12 (regras novas do Beelie): ${changes.join('; ')}.${patch.next_action ? ` Próximo passo: ${patch.next_action}` : ''}` : 'Revisão 10/12: classificação conferida, nada mudou.',
    { category: ai.category, intent: ai.intent, temperature: ai.temperature, stage: ai.stage, changes },
  );
}

// Motor de automação no servidor (service role). Usado por cadence-runner, whatsapp-webhook e email-webhook.
// As decisões (o que fazer em cada etapa, como reagir a uma resposta) vêm dos mesmos módulos puros
// que o app usa no modo de teste: planner.ts e replies.ts.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { PROMPT_VERSION } from '../ai/prompts.ts';
import { withDefaults } from '../ai/assistantDefaults.ts';
import { hasClaude, logRun, modelFor, runTask } from '../ai/claude.ts';
import { hasWhatsapp, sendWhatsapp, toE164Digits, waMeLink } from '../channels/metaWhatsapp.ts';
import { emailHtml, sendEmail } from '../channels/resend.ts';
import { emailProblem } from './emailCheck.ts';
import { inWindow, nextDayWindow, plan, startOfDayBRT, type Effect, type PlanContext } from './planner.ts';
import { instagramFromKnowledge, siteFromKnowledge, withSiteInvite, ADVANCED_STAGES, analyzeReplyRules, checkInterest, hasRealInterest, looksAutomated, looksRefusal, asksForPresentation, messageStage, normalizeAnalysis, parseSubject, renderTemplate, replyDecision, withOptOutFooter, type TemplateData } from './replies.ts';
import { analyzeSignalsRules, beelieBrief, cleanPersonName, collectCorrections, combineSignals, correctionsBrief, mergeIntel, NEED_AREAS, stageLabel, type ConversationSignals } from './beelie.ts';
import { INBOUND_ORIGIN, SITE_ORIGIN, SITE_TOPIC_LABEL, type SiteTopic } from './unknownInbound.ts';
import { META_ORIGIN, metaFormContext } from '../meta/leads.ts';
import { EMAIL_CAMPAIGN_DAILY_CAP, feedCampaigns, QR_CAMPAIGN_DAILY_CAP } from './feeder.ts';
import { huntLeads } from './hunter.ts';
import { checkAiHealth } from './healthAlert.ts';
import { addContacts, samePhone, sendDailyReports } from './ownerChat.ts';
import { DEFAULT_SEND_WINDOW, REPLY_CATEGORY_LABEL, type Cadence, type CadenceStep, type ContextField, type MessageDraft, type ReplyAnalysis, type SendChannel, type SendWindow } from './types.ts';

// deno-lint-ignore no-explicit-any
export type Db = any;
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

export function adminClient(): Db {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY ausentes.');
  return createClient(url, key, { auth: { persistSession: false } });
}

const digits = (s?: string | null) => (s ?? '').replace(/\D/g, '');
const sameDigits = (a?: string | null, b?: string | null) => {
  const x = digits(a);
  const y = digits(b);
  return !!x && !!y && (x === y || x.endsWith(y) || y.endsWith(x)) && Math.min(x.length, y.length) >= 10;
};
const nameOf = (c: Row) => c.trade_name ?? c.legal_name;

async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
}

export async function log(db: Db, ownerId: string, leadId: string, type: string, description: string, payload: Row = {}) {
  await db.from('lead_activities').insert({ owner_id: ownerId, lead_id: leadId, type, description, payload, actor_id: null });
}

async function createTask(db: Db, ownerId: string, t: { leadId?: string; campaignId?: string; title: string; description?: string; ownerName?: string; dueAt?: string; source: string; actionUrl?: string }) {
  await db.from('tasks').insert({
    owner_id: ownerId,
    lead_id: t.leadId ?? null,
    campaign_id: t.campaignId ?? null,
    title: t.title,
    description: t.description ?? null,
    owner_name: t.ownerName ?? null,
    due_at: t.dueAt ?? null,
    source: t.source,
    action_url: t.actionUrl ?? null,
  });
  if (t.leadId) await log(db, ownerId, t.leadId, 'task_created', `Tarefa criada: ${t.title}${t.ownerName ? ` (para ${t.ownerName})` : ''}`);
}

const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/** Tarefas de conversa que têm vida própria (reunião aceita, falar com o indicado): nunca são fundidas. */
const SPECIAL_TASK = /^(Agendar reunião|Falar com)/i;
/** Peso do título: um pedido mais importante não é rebaixado por uma resposta seguinte. */
const taskWeight = (title: string) => (/^(Enviar orçamento|Atendimento automático)/i.test(title) ? 2 : /^(Responder|Enviar informações|Tratar objeção)/i.test(title) ? 1 : 0);

/**
 * Uma tarefa de resposta aberta por lead: a resposta nova atualiza a tarefa existente
 * (descrição, prazo e, se for mais importante, o título) em vez de criar outra.
 */
export async function upsertReplyTask(db: Db, ownerId: string, leadId: string, t: { title: string; description?: string; campaignId?: string | null; ownerName?: string | null; dueAt?: string }) {
  if (SPECIAL_TASK.test(t.title)) {
    const { data: same } = await db.from('tasks').select('id').eq('lead_id', leadId).eq('owner_id', ownerId).eq('status', 'aberta').eq('title', t.title).limit(1);
    if (same?.length) return;
    return createTask(db, ownerId, { leadId, campaignId: t.campaignId ?? undefined, title: t.title, description: t.description, source: 'resposta', ownerName: t.ownerName ?? undefined, dueAt: t.dueAt });
  }
  const { data: open } = await db
    .from('tasks')
    .select('id, title')
    .eq('lead_id', leadId)
    .eq('owner_id', ownerId)
    .eq('source', 'resposta')
    .eq('status', 'aberta')
    .order('created_at', { ascending: false });
  const current = ((open ?? []) as Row[]).find((x) => !SPECIAL_TASK.test(String(x.title ?? '')));
  if (!current) {
    return createTask(db, ownerId, { leadId, campaignId: t.campaignId ?? undefined, title: t.title, description: t.description, source: 'resposta', ownerName: t.ownerName ?? undefined, dueAt: t.dueAt });
  }
  const title = taskWeight(t.title) >= taskWeight(String(current.title)) ? t.title : current.title;
  await db.from('tasks').update({ title, description: t.description ?? null, due_at: t.dueAt ?? null }).eq('id', current.id);
}

/** Canais de entrada: além de WhatsApp e e-mail, respostas no Instagram e no LinkedIn trazidas pelo Muse. */
export type InboundChannel = SendChannel | 'linkedin' | 'instagram';
const CHANNEL_LABEL: Record<InboundChannel, string> = { whatsapp: 'WhatsApp', email: 'e-mail', linkedin: 'LinkedIn', instagram: 'Instagram' };

async function setStage(db: Db, leadId: string, stage: string) {
  // O trigger log_stage_change grava a atividade.
  await db.from('leads').update({ stage }).eq('id', leadId);
}

function isSuppressed(supp: Row[], company: Row, lead: Row): boolean {
  return supp.some(
    (s) =>
      (s.kind === 'phone' && (sameDigits(s.value, company.whatsapp) || sameDigits(s.value, company.phone))) ||
      (s.kind === 'email' && lead.email && s.value.toLowerCase() === String(lead.email).toLowerCase()) ||
      (s.kind === 'cnpj' && company.cnpj && digits(s.value) === digits(company.cnpj)),
  );
}

/** Nome da empresa como as pessoas falam (sem LTDA, ME, S.A., EIRELI e com só a inicial maiúscula). */
function spokenCompany(name: unknown): string {
  const n = String(name ?? '')
    .replace(/\b(ltda|me|epp|eireli|s\/?a|s\.a\.?|cia|mei)\b\.?/gi, '')
    .replace(/[\s,.-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!n) return '';
  return n === n.toUpperCase() ? n.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase()).replace(/\b(De|Da|Do|Das|Dos|E)\b/g, (w) => w.toLowerCase()) : n;
}
/** Garante a abertura "Olá, <primeiro nome ou empresa>, tudo bem?" na primeira mensagem. */
function softOpening(body: string, contact: unknown, company: unknown): string {
  const first = String(contact ?? '').trim().split(/\s+/)[0] || '';
  const who = first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : spokenCompany(company);
  const greet = who ? `Olá, ${who}, tudo bem?` : 'Olá, tudo bem?';
  const text = body.trim();
  if (/^ol[áa](?=[\s,!.])[^\n]{0,60}tudo bem\??/i.test(text)) return text;
  // Tira um cumprimento curto que a IA tenha colocado ("Oi, Ana!", "Olá!") e põe a saudação padrão
  const rest = text.replace(/^(ol[áa]|oi|bom dia|boa tarde|boa noite)(?=[\s,!.])[^.!?\n]{0,40}[.!?,]?\s*/i, '').trim();
  return `${greet}\n\n${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
}

/**
 * Abertura em duas partes (WhatsApp conectado): no primeiro contato envia só "Olá, X, tudo bem?" e guarda
 * o restante em leads.beelie.pendingOpening. Sem contato anterior e sem cumprimento na primeira linha, não divide.
 */
async function splitOpening(db: Db, lead: Row, body: string): Promise<{ greeting: string; rest: string } | null> {
  // Lead do Meta Leads pediu contato: a mensagem vai inteira, na hora.
  if (lead.origin === META_ORIGIN) return null;
  const m = /^(ol[áa](?=[\s,!.])[^\n]{0,60}tudo bem\?)\s*\n+([\s\S]+)$/i.exec(body.trim());
  if (!m) return null;
  const { count } = await db.from('messages').select('id', { count: 'exact', head: true }).eq('lead_id', lead.id).not('sent_at', 'is', null);
  if ((count ?? 0) > 0) return null;
  const rest = m[2].trim();
  const beelie = { ...((lead.beelie as Row) ?? {}), pendingOpening: rest, pendingOpeningAt: new Date().toISOString() };
  const { error } = await db.from('leads').update({ beelie }).eq('id', lead.id);
  if (error) return null; // sem onde guardar, manda a mensagem inteira como antes
  lead.beelie = beelie;
  return { greeting: m[1].trim(), rest };
}
/** Tira a continuação guardada (já foi usada na resposta ou no acompanhamento). */
async function clearPendingOpening(db: Db, lead: Row) {
  // Lê a memória atual (a resposta pode ter acabado de atualizá-la) e tira só a continuação.
  const { data } = await db.from('leads').select('beelie').eq('id', lead.id).maybeSingle();
  const b = { ...((data?.beelie as Row) ?? {}) };
  if (!b.pendingOpening) return;
  delete b.pendingOpening;
  delete b.pendingOpeningAt;
  lead.beelie = b;
  await db.from('leads').update({ beelie: b }).eq('id', lead.id);
}

function companyForAI(c: Row) {
  return {
    legalName: c.legal_name,
    tradeName: c.trade_name,
    segment: c.segment,
    city: c.city,
    state: c.state,
    website: c.website,
    instagram: c.instagram,
    linkedin: c.linkedin,
    employeesRange: c.employees_range,
    companySize: c.company_size,
    cnae: c.cnae,
    fieldProvenance: c.field_provenance,
  };
}

function leadContext(c: Row, lead: Row): ContextField[] {
  const f: ContextField[] = [];
  const add = (field: string, label: string, value?: string | null) => value && f.push({ field, label, value: String(value) });
  add('empresa', 'Empresa', nameOf(c));
  add('segmento', 'Segmento', c.segment);
  add('cidade', 'Cidade', c.city && `${c.city}/${c.state}`);
  add('site', 'Site', c.website);
  add('nome', 'Contato', lead.contact_name);
  add('cargo', 'Cargo', lead.contact_role);
  return f;
}

function templateData(lead: Row, c: Row, p: Row): TemplateData {
  return {
    empresa: nameOf(c),
    nome: lead.contact_name?.split(' ')[0] || undefined,
    cargo: lead.contact_role || undefined,
    cidade: c.city,
    estado: c.state,
    segmento: String(c.segment ?? '').toLowerCase(),
    site: c.website || undefined,
    remetente: p.full_name || undefined,
    minha_empresa: p.company_name || undefined,
    oferta: p.offer || undefined,
  };
}

/** Mesmo comportamento de AutomationService.compose no app. */
/** Persona e base de conhecimento do assistente (Configurações → Assistente de IA); sem linha, o padrão. */
async function assistantFor(db: Db, ownerId: string): Promise<{ name: string; persona: string; knowledge: string }> {
  const { data } = await db.from('assistant_settings').select('name, persona, knowledge, playbooks').eq('owner_id', ownerId).maybeSingle().then(
    (r: { data: Row | null }) => r,
    () => ({ data: null }),
  );
  const a = withDefaults(data);
  return { name: a.name, persona: a.persona, knowledge: a.knowledge };
}

/** Nome do SDR (assistente) do usuário; sem configuração, "Beelie". */
async function sdrName(db: Db, ownerId: string): Promise<string> {
  const { data } = await db.from('assistant_settings').select('name').eq('owner_id', ownerId).maybeSingle().then(
    (r: { data: Row | null }) => r,
    () => ({ data: null }),
  );
  const n = String(data?.name ?? '').trim();
  return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : 'Beelie';
}

/** Mensagens já enviadas e notas do lead: o follow-up continua a conversa em vez de repetir. */
async function conversationContext(db: Db, lead: Row) {
  const [{ data: msgs }, { data: notes }] = await Promise.all([
    db.from('messages').select('channel, final_content, sent_at').eq('lead_id', lead.id).not('sent_at', 'is', null).order('sent_at', { ascending: false }).limit(6),
    db.from('lead_notes').select('body').eq('lead_id', lead.id).order('created_at', { ascending: false }).limit(3),
  ]);
  const history = ((msgs ?? []) as Row[]).reverse().map((m) => ({
    channel: m.channel === 'whatsapp' ? 'WhatsApp' : m.channel === 'email' ? 'E-mail' : 'LinkedIn',
    date: new Date(m.sent_at).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
    text: String(m.final_content).slice(0, 600),
  }));
  const days = lead.last_contact_at ? Math.max(0, Math.floor((Date.now() - new Date(lead.last_contact_at).getTime()) / 864e5)) : undefined;
  return {
    history,
    daysSinceLastContact: days,
    notes: ((notes ?? []) as Row[]).map((n) => String(n.body)),
    brief: 'beelie' in lead ? beelieBrief(lead.beelie, { contactName: lead.contact_name, contactRole: lead.contact_role, email: lead.email }) : undefined,
  };
}

/**
 * As instruções da cadência supõem contatos anteriores ("já recebeu um WhatsApp"). Quando eles não
 * aconteceram (lead sem WhatsApp, etapa pulada), a mensagem não pode dizer que aconteceram.
 */
export function priorContactRule(history: { channel: string }[]): string {
  if (!history.length) {
    return 'IMPORTANTE (vale mais que as instruções acima): este é o PRIMEIRO contato com este lead. Nenhuma mensagem foi enviada antes, nem WhatsApp nem e-mail. Não diga nem dê a entender que já entrou em contato ("te chamei", "mandei mensagem", "complementando", "retomando"). Apresente-se em uma frase.';
  }
  const chans = [...new Set(history.map((h) => h.channel))];
  const missing = ['WhatsApp', 'E-mail'].filter((c) => !chans.includes(c));
  return `IMPORTANTE (vale mais que as instruções acima): os únicos contatos anteriores com este lead foram por ${chans.join(' e ')} (${history.length} mensagem${history.length > 1 ? 's' : ''}).${missing.length ? ` Nunca houve contato por ${missing.join(' nem por ')}: não diga que houve.` : ''}`;
}

async function compose(db: Db, ownerId: string, lead: Row, c: Row, p: Row, cad: Cadence, stepIndex: number, campaignName?: string): Promise<MessageDraft> {
  const step = cad.steps[stepIndex] as Extract<CadenceStep, { type: 'send' }>;
  const stage = messageStage(cad.steps, stepIndex);
  const at = new Date().toISOString();
  const data = templateData(lead, c, p);
  if (step.mode === 'template' && step.template.trim()) {
    const body = renderTemplate(step.template, data);
    return {
      channel: step.channel,
      subject: step.subject ? renderTemplate(step.subject, data).text : undefined,
      body: step.channel === 'email' ? withOptOutFooter(body.text) : body.text,
      context: body.context,
      model: 'template',
      template: step.whatsappTemplate || step.label || 'Template',
      editedByUser: false,
      generatedAt: at,
    };
  }
  // Só o cumprimento saiu e o contato não respondeu: o acompanhamento por WhatsApp é a continuação preparada.
  const pending = typeof lead.beelie?.pendingOpening === 'string' ? (lead.beelie.pendingOpening as string) : '';
  if (pending && step.channel === 'whatsapp' && !step.whatsappTemplate) {
    await clearPendingOpening(db, lead);
    return { channel: step.channel, body: pending, context: leadContext(c, lead), model: modelFor('generateApproach'), template: 'IA — continuação da abertura', editedByUser: false, generatedAt: at };
  }
  if (!hasClaude()) throw new Error('Etapa com IA, mas ANTHROPIC_API_KEY não está configurada.');
  const started = Date.now();
  let raw: string;
  const conv = await conversationContext(db, lead);
  const facts = priorContactRule(conv.history);
  const metaForm = lead.origin === META_ORIGIN ? await metaFormContext(db, lead.id).catch(() => null) : null;
  try {
    const run = await runTask<string>('generateApproach', {
      company: companyForAI(c),
      channel: step.channel,
      options: {
        variant: 0,
        // O SDR que assina a prospecção é o assistente (Beelie), não o usuário.
        senderName: await sdrName(db, ownerId),
        assistant: await assistantFor(db, ownerId),
        senderCompany: p.company_name,
        offer: p.offer,
        contactName: lead.contact_name,
        contactRole: lead.contact_role,
        stage: conv.history.length ? stage : 'primeira',
        instructions: [step.template, metaForm, facts].filter(Boolean).join('\n\n') || undefined,
        ...conv,
        campaignName,
      },
    });
    raw = run.output;
    await logRun(db, ownerId, 'generateApproach', started, 'ok', run.usage);
  } catch (e) {
    await logRun(db, ownerId, 'generateApproach', started, 'error', {});
    throw e;
  }
  const parsed = parseSubject(raw);
  let body = parsed.body;
  // Primeira mensagem começa suave: "Olá, <nome ou empresa>, tudo bem?" (garante mesmo se a IA esquecer)
  if (!conv.history.length && step.channel !== 'linkedin') body = softOpening(body, lead.contact_name, c.trade_name || c.legal_name);
  if (step.channel === 'email') {
    if (p.signature && !body.includes(p.signature)) body = `${body}\n\n${p.signature}`;
    body = withOptOutFooter(body);
  }
  return {
    channel: step.channel,
    subject: parsed.subject ?? (step.subject ? renderTemplate(step.subject, data).text : undefined),
    body,
    context: leadContext(c, lead),
    model: modelFor('generateApproach'),
    template: step.whatsappTemplate ? `IA + template Meta “${step.whatsappTemplate}”` : `IA — ${stage === 'primeira' ? 'mensagem inicial' : stage === 'ultimo' ? 'último contato' : 'acompanhamento'}`,
    editedByUser: false,
    generatedAt: at,
  };
}

// ---------- Executor de cadências ----------

export interface RunSummary {
  activated: number;
  processed: number;
  sent: number;
  failed: number;
  finished: number;
  /** Leads que entraram hoje pela prospecção diária. */
  fed?: number;
  /** Relatórios diários enviados ao dono. */
  reports?: number;
  /** Tarefas antigas de baixo valor concluídas automaticamente. */
  tasksClosed?: number;
  /** Busca automática: buscas feitas e leads novos criados nesta rodada. */
  hunted?: { searches: number; created: number };
  errors: string[];
}

/** Tarefas repetidas (mesmo lead e mesmo título): fica só a mais recente. */
export async function closeDuplicateTasks(db: Db, now = new Date()): Promise<number> {
  const { data } = await db.from('tasks').select('id, lead_id, title, created_at').eq('status', 'aberta').not('lead_id', 'is', null).order('created_at', { ascending: false }).limit(1000);
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const t of (data ?? []) as Row[]) {
    const k = `${t.lead_id}|${t.title}`;
    if (seen.has(k)) dup.push(t.id);
    else seen.add(k);
  }
  for (let i = 0; i < dup.length; i += 100) await db.from('tasks').update({ status: 'concluida', done_at: now.toISOString() }).in('id', dup.slice(i, i + 100));
  return dup.length;
}

/** Tarefas que perdem o sentido com o tempo. Reunião, orçamento e "falar com" nunca são fechadas sozinhas. */
const STALE_TITLES = ['Ler resposta de%', 'Enviar WhatsApp para%', 'Atendimento automático%', 'Enviar informações para%'];
export const STALE_TASK_DAYS = 7;

export async function closeStaleTasks(db: Db, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - STALE_TASK_DAYS * 864e5).toISOString();
  let n = 0;
  for (const t of STALE_TITLES) {
    const { data } = await db
      .from('tasks')
      .update({ status: 'concluida', done_at: now.toISOString() })
      .eq('status', 'aberta')
      .like('title', t)
      .lt('created_at', before)
      .select('id');
    n += (data ?? []).length;
  }
  return n;
}

export async function runDue(db: Db, limit = 50): Promise<RunSummary> {
  const now = new Date();
  const sum: RunSummary = { activated: 0, processed: 0, sent: 0, failed: 0, finished: 0, errors: [] };

  await sweepStaleQrQueue(db).catch(() => undefined);
  await rescueManualWhatsapp(db, now).catch(() => undefined);
  await sendPendingReferralEmails(db, now).catch(() => undefined);
  await resendFailedEmails(db, now).catch(() => undefined);

  // Campanhas agendadas que chegaram na hora.
  const scheduled: Row[] = await must(db.from('campaigns').select('id').eq('status', 'agendada').lte('scheduled_at', now.toISOString()));
  for (const c of scheduled) {
    await db.from('campaigns').update({ status: 'ativa', started_at: now.toISOString() }).eq('id', c.id);
    sum.activated++;
  }

  // Resumo do dia no WhatsApp do dono, na hora escolhida.
  try {
    sum.reports = await sendDailyReports(db, now);
  } catch (err) {
    sum.errors.push(`relatório diário: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Buscas que ficaram "em andamento" (aba fechada, função interrompida) não ficam assim para sempre.
  await db
    .from('searches')
    .update({ status: 'error', error: 'Busca interrompida antes de terminar.' })
    .eq('status', 'running')
    .lt('created_at', new Date(now.getTime() - 15 * 60_000).toISOString())
    .then(() => undefined, () => undefined);

  // Aviso no WhatsApp do dono quando a IA para (limite de gasto, crédito, chave) e quando volta.
  try {
    await checkAiHealth(db, now);
  } catch (err) {
    sum.errors.push(`alerta da IA: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Tarefas de baixo valor esquecidas há mais de 7 dias saem da lista (ler resposta, envio manual, robô).
  try {
    sum.tasksClosed = (await closeStaleTasks(db, now)) + (await closeDuplicateTasks(db, now));
  } catch (err) {
    sum.errors.push(`limpeza de tarefas: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Busca automática: quando a fila de leads novos está baixa, busca empresas novas no Google.
  try {
    const h = await huntLeads(db, now);
    if (h.searches) sum.hunted = { searches: h.searches, created: h.created };
  } catch (err) {
    sum.errors.push(`busca automática: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Prospecção diária: campanhas com entrada automática e limite diário completam o dia com leads da base.
  try {
    const fed = await feedCampaigns(db, now);
    sum.fed = fed.enrolled;
  } catch (err) {
    sum.errors.push(`prospecção diária: ${err instanceof Error ? err.message : String(err)}`);
  }

  const due: Row[] = await must(
    db
      .from('enrollments')
      .select('*, campaigns!inner(id, name, status, owner_name, daily_limit_email, daily_limit_whatsapp, auto_enroll), leads!inner(current_score, origin)')
      .eq('status', 'ativa')
      .eq('campaigns.status', 'ativa')
      .lte('next_run_at', now.toISOString())
      .order('next_run_at')
      .limit(limit),
  );

  // Leads quentes primeiro (pediram contato: anúncio da Meta ou site), depois os melhores leads frios.
  // Com limite diário por número, são eles que usam a cota do dia antes da prospecção fria.
  const warm = (e: Row) => (e.leads?.origin === META_ORIGIN || e.leads?.origin === SITE_ORIGIN ? 1 : 0);
  due.sort((a, b) => warm(b) - warm(a) || (b.leads?.current_score ?? 0) - (a.leads?.current_score ?? 0));
  const touched = new Map<string, boolean>(); // campanha → entrada automática
  for (const e of due) {
    // Trava otimista: só uma execução pega cada inscrição.
    const claimed: Row[] = await must(db.from('enrollments').update({ next_run_at: null }).eq('id', e.id).eq('next_run_at', e.next_run_at).select('id'));
    if (!claimed.length) continue;
    touched.set(e.campaign_id, !!e.campaigns?.auto_enroll);
    try {
      const r = await runEnrollment(db, e, e.campaigns);
      sum.sent += r.sent;
      sum.failed += r.failed;
      sum.processed++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sum.errors.push(`${e.id}: ${msg}`);
      // Tenta de novo em 1 h, sem perder a etapa.
      await db.from('enrollments').update({ next_run_at: new Date(Date.now() + 3600_000).toISOString() }).eq('id', e.id);
    }
  }

  // Campanha sem ninguém ativo termina sozinha (exceto com entrada automática: novos leads ainda podem chegar).
  for (const [id, autoEnroll] of touched) {
    if (autoEnroll) continue;
    const es: Row[] = await must(db.from('enrollments').select('status').eq('campaign_id', id));
    if (es.length && es.every((x) => x.status === 'concluida' || x.status === 'interrompida')) {
      await db.from('campaigns').update({ status: 'finalizada', finished_at: new Date().toISOString() }).eq('id', id);
      sum.finished++;
    }
  }
  return sum;
}

/**
 * Por qual número de WhatsApp a próxima mensagem para o lead sai.
 * - O lead fica sempre com o mesmo número (o da última conversa), se esse número continua ativo.
 * - Lead novo: o número conectado e ativo com mais folga no limite diário.
 * undefined = sem a migration de vários números (comportamento antigo); null = todos no limite hoje.
 */
export async function chooseWaSlot(db: Db, owner: string, leadId: string, now = new Date()): Promise<string | null | undefined> {
  const { data: nums, error } = await db.from('whatsapp_connections').select('slot, status, active, daily_limit').eq('user_id', owner);
  if (error) return undefined;
  const active = ((nums ?? []) as Row[]).filter((n) => n.active !== false);
  if (!active.length) return undefined;
  const since = startOfDayBRT(now).toISOString();
  const { data: today } = await db
    .from('messages')
    .select('wa_slot, template')
    .eq('owner_id', owner)
    .eq('channel', 'whatsapp')
    .not('campaign_id', 'is', null)
    .gte('created_at', since)
    .limit(2000);
  const used = new Map<string, number>();
  for (const m of (today ?? []) as Row[]) {
    if (String(m.template ?? '').startsWith('IA — resposta sugerida')) continue;
    const k = (m.wa_slot as string | null) ?? 'principal';
    used.set(k, (used.get(k) ?? 0) + 1);
  }
  const room = (n: Row) => Number(n.daily_limit ?? QR_CAMPAIGN_DAILY_CAP()) - (used.get(n.slot) ?? 0);

  // Número do lead: última mensagem enviada ou recebida com número; conversa antiga (antes dos vários números) = principal.
  const [{ data: out }, { data: inb }] = await Promise.all([
    db.from('messages').select('wa_slot, created_at').eq('lead_id', leadId).eq('channel', 'whatsapp').not('sent_at', 'is', null).order('created_at', { ascending: false }).limit(1),
    db.from('inbound_messages').select('wa_slot, received_at').eq('lead_id', leadId).eq('channel', 'whatsapp').order('received_at', { ascending: false }).limit(1),
  ]);
  const o = (out ?? [])[0] as Row | undefined;
  const i = (inb ?? [])[0] as Row | undefined;
  const last = !o ? i : !i ? o : String(i.received_at) > String(o.created_at) ? i : o;
  if (last) {
    const sticky = (last.wa_slot as string | null) ?? 'principal';
    const n = active.find((x) => x.slot === sticky);
    // Número do lead fora do ar de vez (erro, ex.: bloqueio 403, ou desconectado): segue por outro
    // número conectado em vez de virar tarefa manual. "Reconectando" (deploy, queda curta) mantém o número.
    const down = n && (n.status === 'erro' || n.status === 'desconectado');
    if (n && !down) return room(n) > 0 ? sticky : null;
  }
  const live = active.filter((n) => n.status === 'conectado' && room(n) > 0).sort((a, b) => room(b) - room(a));
  return live[0]?.slot ?? null;
}

/** Mensagens de prospecção (campanhas) criadas hoje no canal, sem contar as respostas a quem respondeu. */
async function prospectingToday(db: Db, owner: string, channel: 'whatsapp' | 'email'): Promise<number> {
  const since = startOfDayBRT(new Date()).toISOString();
  const base = () => db.from('messages').select('id', { count: 'exact', head: true }).eq('owner_id', owner).eq('channel', channel).not('campaign_id', 'is', null).gte('created_at', since);
  const [{ count: all }, { count: replies }] = await Promise.all([base(), base().like('template', 'IA — resposta sugerida%')]);
  return (all ?? 0) - (replies ?? 0);
}

async function runEnrollment(db: Db, e: Row, camp: Row): Promise<{ sent: number; failed: number }> {
  const owner = e.owner_id as string;
  const [lead, cadRow, profile] = await Promise.all([
    must<Row | null>(db.from('leads').select('*').eq('id', e.lead_id).maybeSingle()),
    must<Row | null>(db.from('cadences').select('*').eq('id', e.cadence_id).maybeSingle()),
    must<Row | null>(db.from('profiles').select('*').eq('id', owner).maybeSingle()),
  ]);
  const company: Row | null = lead ? await must(db.from('companies').select('*').eq('id', lead.company_id).maybeSingle()) : null;
  if (!lead || !cadRow || !company) {
    await db.from('enrollments').update({ status: 'interrompida', stop_reason: 'Lead ou cadência não existe mais.' }).eq('id', e.id);
    return { sent: 0, failed: 0 };
  }
  const cad: Cadence = { id: cadRow.id, name: cadRow.name, stopOnReply: cadRow.stop_on_reply, steps: cadRow.steps ?? [], createdAt: cadRow.created_at, updatedAt: cadRow.updated_at };
  const p = profile ?? {};

  const [supp, replies, msgs] = await Promise.all([
    must<Row[]>(db.from('suppression_list').select('kind, value').eq('owner_id', owner)),
    must<Row[]>(db.from('inbound_messages').select('classification, received_at').eq('lead_id', lead.id).gte('received_at', e.started_at ?? e.created_at)),
    must<Row[]>(db.from('messages').select('status').eq('enrollment_id', e.id)),
  ]);
  const real = replies.filter((r) => r.classification !== 'ausente');
  // E-mail que já voltou, com formato inválido ou de domínio que não recebe mensagens: a cadência segue como se não houvesse e-mail.
  const emailIssue = lead.email ? await emailProblem(db, owner, lead.email) : 'sem e-mail';
  if (lead.email && emailIssue) {
    const { count: noted } = await db.from('lead_activities').select('id', { count: 'exact', head: true }).eq('lead_id', lead.id).eq('payload->>kind', 'email_skipped');
    if (!noted) await log(db, owner, lead.id, 'lead_updated', `E-mail não usado na cadência: ${emailIssue}.`, { kind: 'email_skipped', reason: emailIssue });
  }
  const ctx: PlanContext = {
    now: new Date(),
    replied: real.length > 0,
    interested: real.some((r) => r.classification === 'interessado' || r.classification === 'reuniao'),
    read: msgs.some((m) => m.status === 'read' || m.status === 'replied'),
    suppressed: isSuppressed(supp, company, lead),
    hasWhatsapp: !!company.whatsapp,
    hasWhatsappConsent: !!lead.whatsapp_consent_at,
    // WhatsApp sem API por padrão: a etapa vira tarefa com wa.me. A API oficial (Meta) só é usada
    // se WHATSAPP_AUTO=true e as credenciais estiverem configuradas.
    whatsappAuto: Deno.env.get('WHATSAPP_AUTO') === 'true' && hasWhatsapp(),
    closed: ['cliente', 'nao_interessado'].includes(lead.stage),
    hasEmail: !emailIssue,
    window: (p.send_window as SendWindow) ?? DEFAULT_SEND_WINDOW,
  };

  const result = plan(cad, e.step_index, ctx);

  // Limite diário da campanha: sem cota hoje, a etapa fica para a primeira janela de amanhã.
  const send = result.effects.find((x) => x.kind === 'send' || x.kind === 'manual_whatsapp');
  if (send && 'step' in send) {
    const limit = send.step.channel === 'email' ? camp?.daily_limit_email : camp?.daily_limit_whatsapp;
    if (limit) {
      const { count } = await db
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', e.campaign_id)
        .eq('channel', send.step.channel)
        .gte('created_at', startOfDayBRT(new Date()).toISOString());
      if ((count ?? 0) >= limit) {
        await db.from('enrollments').update({ next_run_at: nextDayWindow(new Date(), ctx.window).toISOString() }).eq('id', e.id);
        return { sent: 0, failed: 0 };
      }
    }
  }

  // Limite diário de prospecção no WhatsApp (todas as campanhas juntas). As respostas do BEELIE a quem
  // respondeu não contam: quem conversa sempre recebe resposta. Passou do limite, a etapa fica para amanhã.
  // Com vários números: cada um tem o próprio limite e o lead fica sempre com o mesmo número.
  let waSlot: string | undefined;
  if (send && 'step' in send && send.step.channel === 'whatsapp') {
    const pick = await chooseWaSlot(db, owner, lead.id);
    const full = pick === null || (pick === undefined && (await prospectingToday(db, owner, 'whatsapp')) >= QR_CAMPAIGN_DAILY_CAP());
    if (full) {
      await db.from('enrollments').update({ next_run_at: nextDayWindow(new Date(), ctx.window).toISOString() }).eq('id', e.id);
      return { sent: 0, failed: 0 };
    }
    waSlot = pick ?? undefined;
  }

  // Limite total de e-mails de campanha por dia: protege a reputação do domínio (e o plano do Resend).
  if (send && 'step' in send && send.step.channel === 'email') {
    if ((await prospectingToday(db, owner, 'email')) >= EMAIL_CAMPAIGN_DAILY_CAP()) {
      await db.from('enrollments').update({ next_run_at: nextDayWindow(new Date(), ctx.window).toISOString() }).eq('id', e.id);
      return { sent: 0, failed: 0 };
    }
  }

  let sent = 0;
  let failed = 0;
  for (const eff of result.effects) {
    const r = await applyEffect(db, eff, e, camp, lead, company, p, cad, waSlot);
    if (r === 'sent') sent++;
    if (r === 'failed') failed++;
  }

  await db
    .from('enrollments')
    .update({ step_index: result.stepIndex, status: result.status, next_run_at: result.nextRunAt?.toISOString() ?? null, last_step_at: new Date().toISOString(), stop_reason: result.stopReason ?? null })
    .eq('id', e.id);

  if (result.status === 'concluida') {
    await log(db, owner, lead.id, 'cadence_completed', 'Cadência concluída sem resposta', { enrollmentId: e.id });
    const { data: fresh } = await db.from('leads').select('stage').eq('id', lead.id).maybeSingle();
    if (fresh && (fresh.stage === 'em_cadencia' || fresh.stage === 'contatado')) await setStage(db, lead.id, 'sem_resposta');
  } else if (result.status === 'interrompida' && result.stopReason) {
    await log(db, owner, lead.id, 'cadence_stopped', `Cadência encerrada: ${result.stopReason}`, { enrollmentId: e.id });
  } else if (result.nextRunAt) {
    const when = result.nextRunAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    await log(db, owner, lead.id, 'cadence_step', `Próxima etapa em ${when}`, { enrollmentId: e.id, stepIndex: result.stepIndex });
  }
  return { sent, failed };
}

async function applyEffect(db: Db, eff: Effect, e: Row, camp: Row, lead: Row, c: Row, p: Row, cad: Cadence, waSlot?: string): Promise<'sent' | 'failed' | 'other'> {
  const owner = e.owner_id as string;
  if (eff.kind === 'skipped') {
    await log(db, owner, lead.id, 'cadence_step', `Etapa ${eff.stepIndex + 1} pulada: ${eff.reason}`, { enrollmentId: e.id });
    return 'other';
  }
  if (eff.kind === 'task') {
    await createTask(db, owner, { leadId: lead.id, campaignId: e.campaign_id, title: eff.title, source: 'cadencia', ownerName: camp?.owner_name });
    return 'other';
  }
  if (eff.kind === 'stage') {
    await setStage(db, lead.id, eff.stage);
    return 'other';
  }

  // Envio: usa a mensagem revisada na preparação (primeiro envio) ou compõe agora.
  const firstSend = cad.steps.findIndex((s) => s.type === 'send');
  const draft: MessageDraft =
    eff.stepIndex === firstSend && e.draft && e.draft.channel === eff.step.channel ? e.draft : await compose(db, owner, lead, c, p, cad, eff.stepIndex, camp?.name);
  const channel: SendChannel = eff.step.channel;
  const sender = channel === 'email' ? p.sender_email || Deno.env.get('EMAIL_FROM_FALLBACK') || null : null;
  const recipient = channel === 'email' ? lead.email : toE164Digits(c.whatsapp ?? '');
  const base = {
    owner_id: owner,
    lead_id: lead.id,
    channel,
    generated_content: draft.body,
    final_content: draft.body,
    model: draft.model,
    prompt_version: PROMPT_VERSION,
    campaign_id: e.campaign_id,
    enrollment_id: e.id,
    step_index: eff.stepIndex,
    subject: draft.subject ?? null,
    sender,
    recipient,
    template: draft.template,
    context: draft.context,
  };

  if (eff.kind === 'manual_whatsapp' && waSlot && recipient) {
    // Lead que já conversava por outro número (que saiu do ar): avisa a troca na primeira linha.
    const { data: prev } = await db.from('messages').select('wa_slot').eq('lead_id', lead.id).eq('channel', 'whatsapp').not('sent_at', 'is', null).order('created_at', { ascending: false }).limit(1);
    const before = (prev ?? [])[0]?.wa_slot as string | null | undefined;
    if (prev?.length && (before ?? 'principal') !== waSlot) {
      const note = 'Aqui é o Beelie, da Oxycom, agora falando por este número.';
      if (!draft.body.includes(note)) {
        draft.body = `${note}\n\n${draft.body}`;
        base.generated_content = draft.body;
        base.final_content = draft.body;
      }
    }
  }

  if (eff.kind === 'manual_whatsapp') {
    // WhatsApp conectado (QR): a mensagem entra na fila do serviço e sai sozinha, com intervalo entre envios.
    // Se o serviço não aceitar (desligado, desconectado, sem configuração), vira tarefa manual como antes.
    if (p?.whatsapp_qr_campaigns !== false && qrServiceConfigured() && recipient) {
      // Primeiro contato em duas partes: sai só o cumprimento; o restante fica guardado e vai quando o contato responder.
      const split = await splitOpening(db, lead, draft.body);
      if (split) {
        draft.body = split.greeting;
        base.generated_content = split.greeting;
        base.final_content = split.greeting;
      }
      const queued: Row = await must(db.from('messages').insert({ ...base, status: 'queued', provider: 'whatsapp_qr', ...(waSlot ? { wa_slot: waSlot } : {}) }).select('id').single());
      const ok = await queueQrSend({ ownerId: owner, leadId: lead.id, messageId: queued.id, phone: recipient, text: draft.body, slot: waSlot });
      if (ok) {
        await log(db, owner, lead.id, 'cadence_step', `WhatsApp na fila do WhatsApp conectado${camp?.name ? ` (${camp.name})` : ''}`, { messageId: queued.id, channel: 'whatsapp', provider: 'whatsapp_qr' });
        return 'sent';
      }
      await db.from('messages').delete().eq('id', queued.id).eq('status', 'queued');
    }
    await db.from('messages').insert({ ...base, status: 'draft', template: `${draft.template} (envio manual)` });
    await createTask(db, owner, {
      leadId: lead.id,
      campaignId: e.campaign_id,
      title: `Enviar WhatsApp para ${nameOf(c)}`,
      description: 'Mensagem pronta. Revise, abra o WhatsApp pelo link, envie e clique em “Marcar como enviado”.',
      source: 'cadencia',
      ownerName: camp?.owner_name,
      actionUrl: waMeLink(c.whatsapp, draft.body),
    });
    return 'other';
  }

  const msg: Row = await must(db.from('messages').insert({ ...base, status: 'queued' }).select('id').single());
  try {
    let r: { externalId: string; provider: string };
    if (channel === 'whatsapp') {
      // Texto livre só dentro de 24 h da última mensagem do contato; fora disso, template aprovado.
      if (!eff.step.whatsappTemplate) {
        const since = new Date(Date.now() - 24 * 3600_000).toISOString();
        const { data: recent } = await db.from('inbound_messages').select('id').eq('lead_id', lead.id).eq('channel', 'whatsapp').gte('received_at', since).limit(1);
        if (!recent?.length) throw new Error('Fora da janela de 24 h do WhatsApp: informe na etapa um template aprovado pela Meta.');
      }
      r = await sendWhatsapp({ to: c.whatsapp, text: draft.body, templateName: eff.step.whatsappTemplate });
    } else {
      if (!sender) throw new Error('Remetente de e-mail não configurado (Configurações → Envio).');
      const html = emailHtml(draft.body, p.signature, { imageUrl: p.signature_image_url, linkUrl: p.signature_link_url, width: p.signature_image_width }) ?? undefined;
      const sdr = await sdrName(db, owner);
      r = await sendEmail({ from: sender, fromName: p.company_name ? `${sdr} | ${p.company_name}` : sdr, to: lead.email, subject: draft.subject || `Contato — ${p.company_name ?? ''}`.trim(), text: draft.body, html });
    }
    const sentAt = new Date().toISOString();
    await db.from('messages').update({ status: 'sent', external_id: r.externalId, provider: r.provider, sent_at: sentAt }).eq('id', msg.id);
    await db.from('leads').update({ last_contact_at: sentAt }).eq('id', lead.id);
    await log(db, owner, lead.id, 'message_sent', `${channel === 'whatsapp' ? 'WhatsApp' : 'E-mail'} enviado${camp?.name ? ` (${camp.name})` : ''}`, { messageId: msg.id, channel, provider: r.provider });
    return 'sent';
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await db.from('messages').update({ status: 'failed', failed_at: new Date().toISOString(), failure_reason: reason }).eq('id', msg.id);
    await log(db, owner, lead.id, 'message_failed', `Falha no envio de ${channel === 'whatsapp' ? 'WhatsApp' : 'e-mail'}: ${reason}`, { messageId: msg.id });
    return 'failed';
  }
}

// ---------- WhatsApp conectado (QR) nas campanhas ----------

const qrUrl = () => (Deno.env.get('WHATSAPP_SERVICE_URL') ?? '').trim().replace(/\/+$/, '');
const qrSecret = () => (Deno.env.get('WHATSAPP_INBOUND_SECRET') ?? '').trim();
export const qrServiceConfigured = () => !!qrUrl() && !!qrSecret();

/** Entrega a mensagem à fila do serviço de WhatsApp. true = aceita (o envio acontece em seguida, com intervalo). */
export async function queueQrSend(body: { ownerId: string; leadId: string; messageId: string; phone: string; text: string; slot?: string | null }): Promise<boolean> {
  try {
    const res = await fetch(`${qrUrl()}/internal/campaign-send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-inbound-secret': qrSecret() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** O serviço não conseguiu enviar a mensagem da campanha: ela vira tarefa manual (wa.me), como antes. */
/** Número que não tem WhatsApp (fixo sem WhatsApp Business, número errado). */
export const NO_WHATSAPP = /n[aã]o tem WhatsApp|not on WhatsApp/i;

export async function qrCampaignFallback(db: Db, ownerId: string, messageId: string, reason: string) {
  // Sem WhatsApp no número: não adianta virar tarefa manual. A cadência desse lead para.
  if (NO_WHATSAPP.test(reason)) {
    const { data: f } = await db
      .from('messages')
      .update({ status: 'failed', failed_at: new Date().toISOString(), failure_reason: reason.slice(0, 300) })
      .eq('id', messageId)
      .eq('owner_id', ownerId)
      .eq('status', 'queued')
      .select('id, lead_id')
      .maybeSingle();
    if (!f) return false;
    const { data: lead } = await db.from('leads').select('company_id').eq('id', f.lead_id).maybeSingle();
    if (lead?.company_id) await db.from('companies').update({ whatsapp_status: 'desconhecido' }).eq('id', lead.company_id);
    await db.from('enrollments').update({ status: 'interrompida', stop_reason: 'número sem WhatsApp', next_run_at: null }).eq('lead_id', f.lead_id).in('status', ['ativa', 'pausada', 'pendente']);
    await log(db, ownerId, f.lead_id, 'message_failed', 'O número deste lead não tem WhatsApp: a prospecção dele parou (sem tarefa para você).', { messageId, reason: 'sem_whatsapp' });
    return true;
  }
  // Falha passageira (serviço reiniciou, WhatsApp desconectado, intervalo): fica na fila e tenta de novo
  // sozinho (até 3 vezes, em 30 min, dentro do horário). Só depois vira tarefa para você.
  const { data: cur } = await db.from('messages').select('id, failure_reason, template').eq('id', messageId).eq('owner_id', ownerId).eq('status', 'queued').maybeSingle();
  if (!cur) return false;
  if (DAILY_LIMIT.test(reason)) {
    // Fica na fila; a rotina tenta de novo no dia seguinte (sem tarefa, sem gastar tentativa).
    await db.from('messages').update({ failure_reason: `limite: ${reason.slice(0, 200)}`, updated_at: new Date().toISOString() }).eq('id', messageId).eq('status', 'queued');
    return true;
  }
  const tries = Number(/^retry:(\d+)/.exec(String(cur.failure_reason ?? ''))?.[1] ?? 0);
  if (tries < QR_MAX_RETRIES) {
    await db
      .from('messages')
      .update({ failure_reason: `retry:${tries + 1}: ${reason.slice(0, 200)}`, updated_at: new Date().toISOString() })
      .eq('id', messageId)
      .eq('status', 'queued');
    return true;
  }
  // Já recuperada uma vez de uma tarefa: fica como tarefa de vez (não volta mais para a fila).
  const final = String(cur.template ?? '').includes(RESCUED) || /recuperada/.test(String(cur.failure_reason ?? ''));
  const { data: m } = await db
    .from('messages')
    .update({ status: 'draft', provider: null, template: `Campanha (envio manual)${final ? ` ${RESCUED}` : ''}`, failure_reason: `${final ? 'final: ' : ''}${reason}`.slice(0, 300) })
    .eq('id', messageId)
    .eq('owner_id', ownerId)
    .eq('status', 'queued')
    .select('id, lead_id, campaign_id, final_content')
    .maybeSingle();
  if (!m) return false;
  const { data: lead } = await db.from('leads').select('id, company_id').eq('id', m.lead_id).maybeSingle();
  const { data: c } = lead ? await db.from('companies').select('*').eq('id', lead.company_id).maybeSingle() : { data: null };
  const { data: camp } = m.campaign_id ? await db.from('campaigns').select('owner_name').eq('id', m.campaign_id).maybeSingle() : { data: null };
  await log(db, ownerId, m.lead_id, 'message_failed', `WhatsApp da campanha não saiu pelo WhatsApp conectado (${reason.slice(0, 120)}). Ficou como tarefa para você enviar.`, { messageId });
  // Uma tarefa de envio manual por lead (nunca repetida).
  const { data: openTask } = await db.from('tasks').select('id').eq('lead_id', m.lead_id).eq('status', 'aberta').like('title', 'Enviar WhatsApp para%').limit(1);
  if (openTask?.length) return true;
  await createTask(db, ownerId, {
    leadId: m.lead_id,
    campaignId: m.campaign_id,
    title: `Enviar WhatsApp para ${c ? nameOf(c) : 'o lead'}`,
    description: 'Mensagem pronta. Revise, abra o WhatsApp pelo link, envie e clique em “Marcar como enviado”.',
    source: 'cadencia',
    ownerName: camp?.owner_name,
    actionUrl: c ? waMeLink(c.whatsapp, m.final_content ?? '') : undefined,
  });
  return true;
}

/** O serviço enviou a mensagem da campanha. */
export async function qrCampaignSent(db: Db, ownerId: string, messageId: string, externalId: string | null, to: string | null) {
  const at = new Date().toISOString();
  const { data: m } = await db
    .from('messages')
    .update({ status: 'sent', provider: 'whatsapp_qr', external_id: externalId, recipient: to, sent_at: at })
    .eq('id', messageId)
    .eq('owner_id', ownerId)
    .eq('status', 'queued')
    .select('id, lead_id, campaign_id')
    .maybeSingle();
  if (!m) return false;
  await db.from('leads').update({ last_contact_at: at }).eq('id', m.lead_id);
  const { data: camp } = m.campaign_id ? await db.from('campaigns').select('name').eq('id', m.campaign_id).maybeSingle() : { data: null };
  await log(db, ownerId, m.lead_id, 'message_sent', `WhatsApp enviado pelo WhatsApp conectado${camp?.name ? ` (${camp.name})` : ''}`, { messageId, channel: 'whatsapp', provider: 'whatsapp_qr' });
  // A tarefa de envio manual desse lead (se havia) perde o sentido: a mensagem já saiu.
  await db.from('tasks').update({ status: 'concluida', done_at: at }).eq('lead_id', m.lead_id).eq('owner_id', ownerId).eq('status', 'aberta').like('title', 'Enviar WhatsApp para%');
  return true;
}

/**
 * Mensagens de campanha que viraram tarefa de envio manual (serviço fora do ar, WhatsApp desconectado):
 * com o WhatsApp conectado de volta e dentro do horário, voltam para a fila e saem sozinhas.
 * A tarefa é concluída quando a mensagem sai. Só rascunhos dos últimos 7 dias que você não abriu.
 */
export async function rescueManualWhatsapp(db: Db, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - 7 * 864e5).toISOString();
  const { data } = await db
    .from('messages')
    .select('id, owner_id, lead_id, recipient, final_content, template, failure_reason')
    .eq('channel', 'whatsapp')
    .eq('status', 'draft')
    .like('template', '%(envio manual)%')
    .not('campaign_id', 'is', null)
    .gte('created_at', since)
    .limit(30);
  const ready = new Map<string, boolean>();
  let n = 0;
  for (const m of (data ?? []) as Row[]) {
    if (!ready.has(m.owner_id)) {
      const [{ data: conn }, { data: p }] = await Promise.all([
        db.from('whatsapp_connections').select('status').eq('user_id', m.owner_id),
        db.from('profiles').select('send_window, whatsapp_qr_campaigns').eq('id', m.owner_id).maybeSingle(),
      ]);
      ready.set(m.owner_id, qrServiceConfigured() && ((conn ?? []) as Row[]).some((x) => x.status === 'conectado') && p?.whatsapp_qr_campaigns !== false && inWindow(now, (p?.send_window as SendWindow) ?? DEFAULT_SEND_WINDOW));
    }
    if (!ready.get(m.owner_id) || /^final:/.test(String(m.failure_reason ?? '')) || String(m.template ?? '').includes(RESCUED)) continue;
    let phone = String(m.recipient ?? '').replace(/\D/g, '');
    if (!phone) {
      const { data: l } = await db.from('leads').select('companies(whatsapp)').eq('id', m.lead_id).maybeSingle();
      phone = toE164Digits(l?.companies?.whatsapp ?? '');
    }
    if (!phone) continue;
    const { data: moved } = await db
      .from('messages')
      .update({ status: 'queued', provider: 'whatsapp_qr', recipient: phone, template: `${String(m.template).replace(/\s*\(envio manual\)/, '')} ${RESCUED}`, failure_reason: 'retry:1: recuperada da tarefa de envio manual' })
      .eq('id', m.id)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();
    if (!moved) continue;
    const slot = await chooseWaSlot(db, m.owner_id, m.lead_id).catch(() => undefined);
    if (slot) await db.from('messages').update({ wa_slot: slot }).eq('id', m.id);
    const ok = await queueQrSend({ ownerId: m.owner_id, leadId: m.lead_id, messageId: m.id, phone, text: String(m.final_content ?? ''), slot });
    if (ok) {
      n++;
      await log(db, m.owner_id, m.lead_id, 'cadence_step', 'WhatsApp que tinha virado tarefa voltou para a fila do WhatsApp conectado e sai sozinho.', { messageId: m.id });
    }
  }
  return n;
}

export const QR_MAX_RETRIES = 3;
/** Envios de campanha por dia no WhatsApp conectado (todas as campanhas). O serviço aceita 60 no total. */
export { EMAIL_CAMPAIGN_DAILY_CAP, QR_CAMPAIGN_DAILY_CAP };
/** O serviço recusou porque o número já mandou o máximo do dia: não é falha, espera o dia seguinte. */
const DAILY_LIMIT = /Limite de \d+ envios por dia/i;
/** Marca de mensagem já recuperada de uma tarefa (fica no template, que as novas tentativas não apagam). */
const RESCUED = '[recuperada]';

/**
 * Fila do WhatsApp conectado parada há mais de 30 min (serviço reiniciou, falha passageira):
 * manda de novo para o serviço, dentro do horário de envio. Depois de 3 tentativas, vira tarefa manual.
 */
export async function sweepStaleQrQueue(db: Db, now = new Date()) {
  const before = new Date(now.getTime() - 30 * 60_000).toISOString();
  const { data } = await db
    .from('messages')
    .select('id, owner_id, lead_id, recipient, final_content, failure_reason, updated_at, created_at, wa_slot')
    .eq('provider', 'whatsapp_qr')
    .eq('status', 'queued')
    .lt('updated_at', before)
    .limit(30);
  const windows = new Map<string, SendWindow>();
  for (const m of (data ?? []) as Row[]) {
    if (!windows.has(m.owner_id)) {
      const { data: p } = await db.from('profiles').select('send_window').eq('id', m.owner_id).maybeSingle();
      windows.set(m.owner_id, (p?.send_window as SendWindow) ?? DEFAULT_SEND_WINDOW);
    }
    if (!inWindow(now, windows.get(m.owner_id)!)) continue; // tenta de novo no horário de envio
    // Recusada pelo limite do dia: só tenta de novo no dia seguinte, sem contar como tentativa.
    if (/^limite:/.test(String(m.failure_reason ?? ''))) {
      if (String(m.updated_at) >= startOfDayBRT(now).toISOString()) continue;
      await db.from('messages').update({ failure_reason: 'retry:0: novo dia', updated_at: now.toISOString() }).eq('id', m.id).eq('status', 'queued');
      if (m.recipient) await queueQrSend({ ownerId: m.owner_id, leadId: m.lead_id, messageId: m.id, phone: String(m.recipient), text: String(m.final_content ?? ''), slot: m.wa_slot });
      continue;
    }
    const tries = Number(/^retry:(\d+)/.exec(String(m.failure_reason ?? ''))?.[1] ?? 0);
    if (tries >= QR_MAX_RETRIES || !m.recipient) {
      await qrCampaignFallback(db, m.owner_id, m.id, String(m.failure_reason ?? 'o serviço de WhatsApp não enviou').replace(/^retry:\d+:\s*/, ''));
      continue;
    }
    await db.from('messages').update({ failure_reason: `retry:${tries + 1}: reenviada para a fila`, updated_at: now.toISOString() }).eq('id', m.id).eq('status', 'queued');
    const ok = await queueQrSend({ ownerId: m.owner_id, leadId: m.lead_id, messageId: m.id, phone: String(m.recipient), text: String(m.final_content ?? ''), slot: m.wa_slot });
    if (ok) await log(db, m.owner_id, m.lead_id, 'cadence_step', 'WhatsApp reenviado para a fila do WhatsApp conectado (tentativa automática).', { messageId: m.id, retry: tries + 1 });
  }
}

// ---------- Status de entrega (webhooks) ----------

const ORDER = ['queued', 'sent', 'delivered', 'read', 'replied'];

/** Atualiza o status de uma mensagem pelo ID do provedor, sem regredir (lido não volta a entregue). */
export async function updateDelivery(db: Db, provider: string, externalId: string, status: 'sent' | 'delivered' | 'read' | 'failed', at: string, reason?: string) {
  const { data: m } = await db.from('messages').select('id, owner_id, lead_id, channel, status').eq('provider', provider).eq('external_id', externalId).maybeSingle();
  if (!m) return false;
  if (status === 'failed') {
    await db.from('messages').update({ status: 'failed', failed_at: at, failure_reason: reason ?? 'Falha informada pelo provedor' }).eq('id', m.id);
    await log(db, m.owner_id, m.lead_id, 'message_failed', `${m.channel === 'whatsapp' ? 'WhatsApp' : 'E-mail'} não entregue: ${reason ?? 'falha no provedor'}`, { messageId: m.id });
    return true;
  }
  if (m.status === 'failed' || ORDER.indexOf(status) <= ORDER.indexOf(m.status)) return true;
  const patch: Row = { status };
  if (status === 'delivered') patch.delivered_at = at;
  if (status === 'read') patch.read_at = at;
  await db.from('messages').update(patch).eq('id', m.id);
  return true;
}

// ---------- Respostas recebidas ----------

/** Encontra o lead pelo destinatário da última mensagem enviada (é quem está respondendo). */
export async function findLeadByRecipient(db: Db, channel: SendChannel, address: string): Promise<{ ownerId: string; leadId: string } | null> {
  const key = channel === 'email' ? address.trim().toLowerCase() : toE164Digits(address);
  const q = db.from('messages').select('owner_id, lead_id').eq('channel', channel).not('sent_at', 'is', null).order('sent_at', { ascending: false }).limit(1);
  const { data } = channel === 'email' ? await q.ilike('recipient', key) : await q.eq('recipient', key);
  if (data?.[0]) return { ownerId: data[0].owner_id, leadId: data[0].lead_id };
  if (channel === 'email') {
    const { data: leads } = await db.from('leads').select('id, owner_id').ilike('email', key).limit(1);
    if (leads?.[0]) return { ownerId: leads[0].owner_id, leadId: leads[0].id };
  }
  return null;
}

/** Conversa unificada (WhatsApp + e-mail), em ordem cronológica: o Beelie lembra de tudo. */
async function loadConversation(db: Db, leadId: string, limit = 14) {
  const [{ data: sent }, { data: inb }] = await Promise.all([
    db.from('messages').select('channel, final_content, sent_at, updated_at, status').eq('lead_id', leadId).order('created_at', { ascending: false }).limit(20),
    db.from('inbound_messages').select('channel, body, received_at').eq('lead_id', leadId).order('received_at', { ascending: false }).limit(20),
  ]);
  const ch = (c: string) => (c === 'email' ? 'e-mail' : c === 'whatsapp' ? 'WhatsApp' : c);
  const out = ((sent ?? []) as Row[])
    .filter((m) => m.sent_at || m.status === 'opened_whatsapp')
    .map((m) => ({ from: 'vendedor' as const, at: String(m.sent_at ?? m.updated_at), channel: ch(m.channel), text: String(m.final_content ?? '').slice(0, 800) }));
  const ins = ((inb ?? []) as Row[]).map((r) => ({ from: 'lead' as const, at: String(r.received_at), channel: ch(r.channel), text: String(r.body ?? '').slice(0, 800) }));
  return [...out, ...ins].sort((a, b) => a.at.localeCompare(b.at)).slice(-limit);
}

/** Categorias em que a IA não sugere resposta (o lead pediu para parar ou é resposta automática). */
const NO_SUGGESTION = new Set(['sem_contato', 'ausente']);

/**
 * Sugestão de resposta da IA para o vendedor revisar (nunca é enviada sozinha).
 * Objetivo: aquecer o lead e marcar uma conversa rápida. Grava como mensagem "draft".
 */
export interface ReplySuggestionDraft {
  id: string;
  body: string;
  intent: string;
  note: string;
}

async function suggestReplyDraft(db: Db, ownerId: string, lead: Row, company: Row, channel: InboundChannel, category: string, campaignId?: string | null): Promise<ReplySuggestionDraft | null> {
  if (!hasClaude() || NO_SUGGESTION.has(category)) return null;
  const [conv, { data: p }] = await Promise.all([loadConversation(db, lead.id, 12), db.from('profiles').select('full_name, company_name, offer').eq('id', ownerId).maybeSingle()]);
  // Persona e base de conhecimento do usuário; sem tabela ou sem linha, usa o padrão.
  const { data: cfg } = await db.from('assistant_settings').select('name, persona, knowledge, playbooks').eq('owner_id', ownerId).maybeSingle().then(
    (r: { data: Row | null }) => r,
    () => ({ data: null }),
  );
  const assistant = withDefaults(cfg);
  const day = (iso: string) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const conversation = conv.map((m) => ({ from: m.from, date: `${day(m.at)}, ${m.channel}`, text: m.text }));
  if (!conversation.length || conversation[conversation.length - 1].from !== 'lead') return null;

  const started = Date.now();
  try {
    const run = await runTask<{ message: string; intent: string; note: string }>('suggestReply', {
      channel,
      category,
      // O SDR é o assistente (Beelie), nunca o nome do usuário.
      sender: { name: assistant.name, company: p?.company_name, offer: p?.offer },
      contact: { name: lead.contact_name, role: lead.contact_role },
      company: companyForAI(company),
      conversation,
      assistant,
      brief: beelieBrief(lead.beelie, { contactName: lead.contact_name, contactRole: lead.contact_role, email: lead.email }),
      // Lead que chamou sozinho: o Beelie não fez abordagem e ainda não conhece a empresa.
      inbound: lead.origin === INBOUND_ORIGIN || lead.origin === SITE_ORIGIN,
      // Veio pelo site do Oxyhub: modo atendimento (e o assunto que a pessoa escolheu no site).
      site:
        lead.origin === SITE_ORIGIN
          ? SITE_TOPIC_LABEL[((lead.tags ?? []) as string[]).find((t) => t.startsWith('site-'))?.slice(5) as SiteTopic] ?? SITE_TOPIC_LABEL.contato
          : undefined,
      // Abertura em duas partes: a continuação preparada vai agora, depois da resposta ao cumprimento.
      pendingOpening: typeof lead.beelie?.pendingOpening === 'string' ? lead.beelie.pendingOpening : undefined,
    });
    await logRun(db, ownerId, 'suggestReply', started, 'ok', run.usage);
    await clearPendingOpening(db, lead);
    // Fim de conversa: sempre com o convite para o site e o Instagram da empresa.
    const raw = run.output.message?.trim();
    const body = raw
      ? withSiteInvite(raw, run.output.intent, siteFromKnowledge(assistant.knowledge), conversation.filter((m) => m.from === 'vendedor').map((m) => m.text), instagramFromKnowledge(assistant.knowledge), conversation[conversation.length - 1]?.text)
      : raw;
    if (!body) return null;
    // Uma sugestão por vez: a anterior, se não foi enviada, é substituída.
    await db.from('messages').delete().eq('lead_id', lead.id).eq('channel', channel).eq('status', 'draft').like('template', 'IA — resposta sugerida%');
    const ins: Row = await must(db.from('messages').insert({
      owner_id: ownerId,
      lead_id: lead.id,
      channel,
      generated_content: body,
      final_content: body,
      model: modelFor('suggestReply'),
      prompt_version: PROMPT_VERSION,
      campaign_id: campaignId ?? null,
      recipient: channel === 'email' ? lead.email : channel === 'whatsapp' ? toE164Digits(company.whatsapp ?? '') : null,
      template: `IA — resposta sugerida (${run.output.intent})`,
      context: [],
      status: 'draft',
    }).select('id').single());
    return { id: ins.id, body, intent: run.output.intent, note: run.output.note ?? '' };
  } catch (err) {
    await logRun(db, ownerId, 'suggestReply', started, 'error', {});
    console.error('suggestReply', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Últimas correções da equipe ("o Beelie errou"), em todos os leads do dono: exemplos para a classificação. */
async function teamCorrections(db: Db, ownerId: string): Promise<string | undefined> {
  const { data } = await db.from('leads').select('beelie').eq('owner_id', ownerId).not('beelie->corrections', 'is', null).order('updated_at', { ascending: false }).limit(40);
  return correctionsBrief(collectCorrections(((data ?? []) as Row[]).map((r) => r.beelie))) || undefined;
}

/** Mesmo comportamento de AutomationService.receiveReply no app. */
export async function handleInbound(db: Db, i: { ownerId: string; leadId: string; channel: InboundChannel; from: string; body: string; externalId?: string; receivedAt?: string; /** WhatsApp conectado: a tarefa só é criada depois de saber se o Beelie responde sozinho. */ deferTask?: boolean }) {
  const text = i.body.trim();
  if (!text) return null;
  if (i.externalId) {
    const { data: dup } = await db.from('inbound_messages').select('id').eq('owner_id', i.ownerId).eq('channel', i.channel).eq('external_id', i.externalId).maybeSingle();
    if (dup) return dup; // webhook repetido
  }
  const lead: Row = await must(db.from('leads').select('*').eq('id', i.leadId).single());
  const company: Row = await must(db.from('companies').select('*').eq('id', lead.company_id).single());
  const name = nameOf(company);

  let cls: ReplyAnalysis = analyzeReplyRules(text);
  const history = await loadConversation(db, lead.id, 10);
  const lastOutbound = [...history].reverse().find((m) => m.from === 'vendedor')?.text;
  let aiSignals: Partial<ConversationSignals> | null = null;
  if (hasClaude()) {
    const started = Date.now();
    try {
      const run = await runTask<Partial<ReplyAnalysis> & Partial<ConversationSignals>>('classifyReply', {
        text,
        context: `Empresa ${name}, etapa atual: ${lead.stage}`,
        conversation: history.map((m) => ({ from: m.from === 'lead' ? 'lead' : 'beelie', text: m.text })),
        brief: beelieBrief(lead.beelie, { contactName: lead.contact_name, contactRole: lead.contact_role, email: lead.email }),
        corrections: await teamCorrections(db, i.ownerId),
      });
      cls = normalizeAnalysis(run.output, text);
      aiSignals = run.output;
      await logRun(db, i.ownerId, 'classifyReply', started, 'ok', run.usage);
    } catch {
      await logRun(db, i.ownerId, 'classifyReply', started, 'error', {});
    }
  }

  // Interesse só com sinal real na conversa (não basta responder).
  const signals = combineSignals(aiSignals, analyzeSignalsRules(text, lastOutbound, { companyName: name, category: cls.category }));
  // Mensagem de robô (menu, assistente virtual, saudação automática repetida, pedido que trata a Oxycom
  // como cliente) não é interesse, orçamento, reunião, objeção nem retorno combinado.
  const leadMsgs = history.filter((m) => m.from === 'lead').map((m) => norm(m.text));
  const repeated = leadMsgs.filter((x) => x && x === norm(text)).length >= 1 && norm(text).length > 20;
  const automated = looksAutomated(text) || repeated;
  if (automated && !['nao_interessado', 'sem_contato', 'ausente'].includes(cls.category)) {
    cls = { ...cls, category: 'nao_identificado', classification: 'outro', suggestedAction: 'Resposta automática: pedir o contato de uma pessoa do comercial (nome e WhatsApp) ou buscar por outro canal.' };
  }
  if (automated) signals.intent = 'resposta_automatica';
  // Recusa educada nunca é oportunidade.
  if (!automated && looksRefusal(text) && !['nao_interessado', 'sem_contato'].includes(cls.category)) {
    cls = { ...cls, category: 'nao_interessado', classification: 'nao_interessado', suggestedAction: 'Agradecer e encerrar a prospecção. Não insistir.' };
    signals.intent = 'sem_interesse';
  }
  // Pediu apresentação/contato da Oxycom: é enviar o que foi pedido, não orçamento.
  if (!automated && cls.category === 'orcamento' && asksForPresentation(text)) {
    cls = { ...cls, category: 'informacoes', classification: 'interessado', suggestedAction: 'Enviar a apresentação da Oxycom (ou o contato pedido) para a pessoa avaliar.' };
  }
  signals.sourceText = history.filter((m) => m.from === 'lead').map((m) => m.text).concat(text).join('\n');
  cls = checkInterest(cls, signals);

  const active: Row[] = await must(db.from('enrollments').select('id, status, campaign_id').eq('lead_id', lead.id).in('status', ['ativa', 'pausada']));
  const enr = active[0];
  const camp: Row | null = enr ? await must(db.from('campaigns').select('id, owner_name').eq('id', enr.campaign_id).maybeSingle()) : null;
  const at = i.receivedAt ?? new Date().toISOString();

  const inbound = await must(
    db
      .from('inbound_messages')
      .insert({
        owner_id: i.ownerId,
        lead_id: lead.id,
        channel: i.channel,
        from_address: i.from,
        body: text,
        received_at: at,
        external_id: i.externalId ?? null,
        campaign_id: enr?.campaign_id ?? null,
        enrollment_id: enr?.id ?? null,
        classification: cls.classification,
        confidence: cls.confidence,
        summary: cls.summary,
      })
      .select('id')
      .single(),
  );

  const { data: last } = await db.from('messages').select('id').eq('lead_id', lead.id).eq('channel', i.channel).not('sent_at', 'is', null).order('sent_at', { ascending: false }).limit(1);
  if (last?.[0]) await db.from('messages').update({ status: 'replied', replied_at: at }).eq('id', last[0].id);
  // Próxima ação sugerida pela IA; "falar depois" agenda a data de retorno.
  const next: Row = {};
  if (cls.category !== 'ausente') {
    next.next_action = cls.suggestedAction;
    next.next_action_at =
      cls.category === 'sem_contato' || cls.category === 'nao_interessado'
        ? null
        : cls.category === 'posteriormente'
          ? new Date(Date.now() + (cls.followUpDays ?? 30) * 864e5).toISOString()
          : at;
  }
  await db.from('leads').update({ last_contact_at: at, ...next }).eq('id', lead.id);
  const inboundId = (inbound as Row).id;
  await log(db, i.ownerId, lead.id, 'reply_received', `Resposta recebida (${CHANNEL_LABEL[i.channel]})`, { inboundId });
  await log(db, i.ownerId, lead.id, 'reply_classified', `IA classificou como “${REPLY_CATEGORY_LABEL[cls.category]}”`, {
    inboundId,
    category: cls.category,
    classification: cls.classification,
    confidence: cls.confidence,
    summary: cls.summary,
    suggestedAction: cls.suggestedAction,
  });

  // Beelie: memória da conversa e enriquecimento do cadastro (só dado confirmado e não corrigido por pessoa).
  const intelResult = await applyBeelie(db, i.ownerId, lead, company, signals, at, camp, cls.category === 'reuniao');
  // Só robô respondeu até agora: Identificação · Frio (nunca Engajamento/Quente por mensagem automática).
  if (automated && intelResult?.intel && leadMsgs.every((x) => looksAutomated(x) || x === norm(text))) {
    const it = intelResult.intel;
    if (it.stage !== 'encerrado' && (it.stage !== 'identificacao' && it.stage !== 'abertura' || it.temperature !== 'frio')) {
      it.stage = it.stage === 'abertura' ? 'abertura' : 'identificacao';
      it.temperature = 'frio';
      await db.from('leads').update({ beelie: it }).eq('id', lead.id);
    }
  }

  const d = replyDecision(cls.category, name, signals);
  if (d.suppress) {
    const reason = `Pediu para não receber mensagens (${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })})`;
    const rows: Row[] = [];
    if (company.whatsapp) rows.push({ owner_id: i.ownerId, kind: 'phone', value: company.whatsapp, reason });
    if (company.phone && !sameDigits(company.phone, company.whatsapp)) rows.push({ owner_id: i.ownerId, kind: 'phone', value: company.phone, reason });
    if (lead.email && i.channel === 'email') rows.push({ owner_id: i.ownerId, kind: 'email', value: String(lead.email).toLowerCase(), reason });
    if (rows.length) await db.from('suppression_list').upsert(rows, { onConflict: 'owner_id,kind,value', ignoreDuplicates: true });
  }
  for (const e of active) {
    if (d.enrollments === 'stop') await db.from('enrollments').update({ status: 'interrompida', stop_reason: d.reason, next_run_at: null }).eq('id', e.id);
    if (d.enrollments === 'pause' && e.status === 'ativa') await db.from('enrollments').update({ status: 'pausada', stop_reason: d.reason }).eq('id', e.id);
    if (d.enrollments !== 'none') {
      const verb = d.enrollments === 'stop' ? 'cadence_stopped' : 'cadence_paused';
      await log(db, i.ownerId, lead.id, verb, `Cadência ${d.enrollments === 'stop' ? 'encerrada' : 'pausada'}: ${d.reason}`, { enrollmentId: e.id });
    }
  }
  // Quem já pediu para parar ou disse que não tem interesse não volta para "respondeu" com uma mensagem neutra.
  const keepClosed = lead.stage === 'nao_interessado' && !d.stage?.force && d.stage?.to === 'respondeu';
  if (d.stage && !keepClosed && lead.stage !== d.stage.to && (d.stage.force || !ADVANCED_STAGES.includes(lead.stage))) await setStage(db, lead.id, d.stage.to);
  // Recusa (pela resposta ou pela leitura do Beelie): fecha sozinho, sem depender de alguém abrir o lead.
  const refused = cls.category === 'nao_interessado' || cls.category === 'sem_contato' || intelResult?.intel?.stage === 'encerrado';
  if (refused && lead.stage !== 'cliente') {
    const capped = Math.min(Number(lead.current_score ?? 0), 25);
    await db.from('leads').update({ stage: 'nao_interessado', current_score: capped, score_tier: 'baixa', next_action: 'Agradecer e encerrar a prospecção. Não insistir.', next_action_at: null }).eq('id', lead.id);
    await log(db, i.ownerId, lead.id, 'lead_updated', 'Lead encerrado automaticamente: recusou ou pediu para não ser contatado (score limitado a 25).', { kind: 'closed_by_beelie' });
  }
  const suggestion = d.suppress ? null : await suggestReplyDraft(db, i.ownerId, lead, company, i.channel, cls.category, camp?.id);
  if (suggestion) await log(db, i.ownerId, lead.id, 'message_generated', 'IA sugeriu uma resposta', { kind: 'reply_suggestion', messageId: suggestion.id, note: suggestion.note, intent: suggestion.intent });
  let task: { title: string; description: string; campaignId: string | null; ownerName: string | null; dueAt: string } | null = null;
  if (d.task) {
    const extra = suggestion ? ` Resposta da IA pronta no perfil do lead (Gerar abordagem).${suggestion.note ? ` ${suggestion.note}` : ''}` : '';
    task = { title: d.task.title, description: `${d.task.description ?? ''}${extra}`.trim(), campaignId: camp?.id ?? null, ownerName: camp?.owner_name ?? lead.owner_name ?? null, dueAt: at };
    if (!i.deferTask) await upsertReplyTask(db, i.ownerId, lead.id, task);
  }
  // body: o texto recebido segue junto (a navegação em menus e a detecção de robô leem dele).
  return { ...(inbound as Row), body: text, suggestion, category: cls.category, interest: hasRealInterest(signals), beelie: intelResult?.intel ?? null, task: i.deferTask ? task : null };
}

/** E-mail pronto para sair (Resend + remetente configurados) e IA disponível. */
async function emailReady(db: Db, ownerId: string): Promise<boolean> {
  if (!Deno.env.get('RESEND_API_KEY') || !hasClaude()) return false;
  const { data: p } = await db.from('profiles').select('sender_email').eq('id', ownerId).maybeSingle();
  return !!(p?.sender_email || Deno.env.get('EMAIL_FROM_FALLBACK'));
}

/**
 * Indicações por e-mail que ainda não receberam o e-mail de apresentação: indicação de setor sem nome
 * de pessoa (espera 15 min, o nome costuma vir na mensagem seguinte) ou que chegou fora do horário.
 * Roda a cada execução do runner; envia dentro do horário de envio, uma vez por destinatário.
 */
export async function sendPendingReferralEmails(db: Db, now = new Date()): Promise<number> {
  if (!Deno.env.get('RESEND_API_KEY') || !hasClaude()) return 0;
  const since = new Date(now.getTime() - 3 * 864e5).toISOString();
  // Só leads com contato indicado na memória do BEELIE (são poucos), mais recentes primeiro.
  const { data } = await db
    .from('leads')
    .select('*')
    .not('beelie->facts->referred_contact', 'is', null)
    .gte('updated_at', since)
    .order('updated_at', { ascending: false })
    .limit(200);
  let n = 0;
  for (const lead of (data ?? []) as Row[]) {
    const f = lead.beelie?.facts ?? {};
    const email = String(f.referred_contact?.value ?? '').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    const at = Date.parse(f.referred_contact?.at ?? f.referred_name?.at ?? '');
    if (!(f.referred_name && cleanPersonName(String(f.referred_name.value))) && Number.isFinite(at) && now.getTime() - at < 15 * 60_000) continue; // o nome pode vir ainda
    const { data: done } = await db.from('messages').select('id').eq('lead_id', lead.id).eq('channel', 'email').eq('recipient', email).limit(1);
    if (done?.length) continue;
    const { data: company } = await db.from('companies').select('*').eq('id', lead.company_id).maybeSingle();
    if (!company) continue;
    // Nome guardado por versão antiga pode ser um setor ("Compras"): vale como setor.
    const person = f.referred_name?.value && cleanPersonName(String(f.referred_name.value)) ? String(f.referred_name.value) : undefined;
    const dept = (f.referred_role?.value as string | undefined) ?? (f.referred_name && !person ? String(f.referred_name.value) : undefined);
    const name = person ?? (dept ? `equipe de ${dept}` : 'equipe');
    try {
      if (await sendReferralEmail(db, lead.owner_id, lead, company, { name, role: person ? dept : undefined, email })) {
        n++;
        // A tarefa "Falar com" desse lead (se havia) perde o sentido: o e-mail saiu.
        await db.from('tasks').update({ status: 'concluida', done_at: now.toISOString() }).eq('lead_id', lead.id).eq('status', 'aberta').like('title', 'Falar com%');
      }
    } catch (err) {
      const why = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 220);
      console.error('referral email (rotina)', why);
      // O motivo aparece na linha do tempo do lead (no máximo uma vez a cada 6 h).
      const { count } = await db.from('lead_activities').select('id', { count: 'exact', head: true }).eq('lead_id', lead.id).eq('payload->>kind', 'referral_email_failed').gte('created_at', new Date(now.getTime() - 6 * 3600_000).toISOString());
      if (!count) await log(db, lead.owner_id, lead.id, 'message_failed', `E-mail para ${name} (${email}) não saiu: ${why}`, { kind: 'referral_email_failed' });
    }
  }
  return n;
}

/**
 * E-mail de apresentação para a pessoa indicada na conversa ("o contato da responsável é jamille@...").
 * Só envia com e-mail configurado (Resend + remetente), IA disponível, dentro do horário de envio,
 * fora da lista de opt-out e uma vez por destinatário. Devolve true quando enviou.
 */
export async function sendReferralEmail(db: Db, ownerId: string, lead: Row, company: Row, ref: { name: string; role?: string; email: string }): Promise<boolean> {
  const email = ref.email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !hasClaude() || !Deno.env.get('RESEND_API_KEY')) return false;
  const { data: p } = await db.from('profiles').select('*').eq('id', ownerId).maybeSingle();
  const sender = p?.sender_email || Deno.env.get('EMAIL_FROM_FALLBACK') || null;
  if (!p || !sender) return false;
  if (!inWindow(new Date(), (p.send_window as SendWindow) ?? DEFAULT_SEND_WINDOW)) return false;
  const { data: supp } = await db.from('suppression_list').select('id').eq('owner_id', ownerId).eq('kind', 'email').eq('value', email).limit(1);
  if (supp?.length) return false;
  const { data: dup } = await db.from('messages').select('id').eq('lead_id', lead.id).eq('channel', 'email').eq('recipient', email).limit(1);
  if (dup?.length) return false;

  const referrer = lead.contact_name ? String(lead.contact_name).split(' ')[0] : null;
  const first = ref.name.split(' ')[0];
  const sdr = await sdrName(db, ownerId);
  const started = Date.now();
  let raw: string;
  try {
    const run = await runTask<string>('generateApproach', {
      company: companyForAI(company),
      channel: 'email',
      options: {
        variant: 0,
        senderName: sdr,
        assistant: await assistantFor(db, ownerId),
        senderCompany: p.company_name,
        offer: p.offer,
        contactName: /^equipe/i.test(ref.name) ? undefined : ref.name,
        contactRole: ref.role,
        stage: 'primeira',
        instructions: /^equipe/i.test(ref.name)
          ? `O contato da ${ref.name} (${email}) foi passado na conversa pelo WhatsApp com ${referrer ? `${referrer}, da ` : 'a equipe da '}${nameOf(company)}, sem o nome de uma pessoa. Escreva para a ${ref.name} ("Olá, ${ref.name}"), cite que ${referrer ?? 'o atendimento'} passou o contato e peça, se não for com eles, que encaminhem para quem cuida do marketing ou do comercial. E-mail curto, com assunto.`
          : `${first} foi indicad${/a$/i.test(first) ? 'a' : 'o'} como responsável${ref.role ? ` (${ref.role})` : ' pela área'} na conversa pelo WhatsApp com ${referrer ? `${referrer}, da ` : 'a equipe da '}${nameOf(company)}. Abra citando a indicação (ex.: "${referrer ? `O ${referrer}` : 'A equipe'} da ${nameOf(company)} me passou seu contato"). E-mail curto, com assunto, uma pergunta e convite para uma conversa rápida.`,
        ...(await conversationContext(db, lead)),
      },
    });
    raw = run.output;
    await logRun(db, ownerId, 'generateApproach', started, 'ok', run.usage);
  } catch (e) {
    await logRun(db, ownerId, 'generateApproach', started, 'error', {});
    throw e;
  }
  const parsed = parseSubject(raw);
  let body = parsed.body;
  if (p.signature && !body.includes(p.signature)) body = `${body}\n\n${p.signature}`;
  body = withOptOutFooter(body);
  const subject = parsed.subject || `${nameOf(company)} — indicação`;
  const html = emailHtml(body, p.signature, { imageUrl: p.signature_image_url, linkUrl: p.signature_link_url, width: p.signature_image_width }) ?? undefined;
  const r = await sendEmail({ from: sender, fromName: p.company_name ? `${sdr} | ${p.company_name}` : sdr, to: email, subject, text: body, html });
  const at = new Date().toISOString();
  await db.from('messages').insert({
    owner_id: ownerId,
    lead_id: lead.id,
    channel: 'email',
    generated_content: body,
    final_content: body,
    status: 'sent',
    model: modelFor('generateApproach'),
    prompt_version: PROMPT_VERSION,
    subject,
    sender,
    recipient: email,
    template: 'IA — e-mail para indicado',
    provider: r.provider,
    external_id: r.externalId,
    sent_at: at,
  });
  // A resposta dela por e-mail cai neste lead: o e-mail do lead passa a ser o da indicada (se não tinha).
  if (!lead.email) await db.from('leads').update({ email }).eq('id', lead.id);
  await log(db, ownerId, lead.id, 'message_sent', `E-mail de apresentação enviado para ${ref.name} (${email}), indicad${/a$/i.test(first) ? 'a' : 'o'} na conversa.`, { channel: 'email', provider: r.provider, kind: 'referral_email' });
  return true;
}

/** Aplica a análise ao lead: memória (leads.beelie), cadastro, outro responsável e reunião. */
async function applyBeelie(db: Db, ownerId: string, lead: Row, company: Row, signals: ConversationSignals, at: string, camp: Row | null, meetingTaskByDecision = false) {
  if (!('beelie' in lead)) return null; // migration ainda não aplicada: segue sem a memória
  const r = mergeIntel(lead.beelie, { contactName: lead.contact_name, contactRole: lead.contact_role, email: lead.email }, signals, at, { companyName: nameOf(company), text: signals.sourceText });
  const patch: Row = { beelie: r.intel };
  if (r.patch.contactName) patch.contact_name = r.patch.contactName;
  if (r.patch.contactRole) patch.contact_role = r.patch.contactRole;
  if (r.patch.email) patch.email = r.patch.email;
  await db.from('leads').update(patch).eq('id', lead.id);
  Object.assign(lead, patch); // a sugestão de resposta usa o cadastro atualizado

  const applied = r.learned.filter((l) => l.applied);
  if (applied.length) await log(db, ownerId, lead.id, 'lead_updated', `Cadastro atualizado pelo Beelie: ${applied.map((l) => `${l.label} → ${l.value}`).join(', ')}`, { kind: 'beelie_update', fields: applied });
  const noted = r.learned.filter((l) => !l.applied);
  if (noted.length) await log(db, ownerId, lead.id, 'lead_updated', `Beelie identificou: ${noted.map((l) => `${l.label}: ${l.value}`).join(' · ')}`, { kind: 'beelie_note', fields: noted });
  await log(db, ownerId, lead.id, 'lead_updated', `Beelie: ${stageLabel(r.intel.stage)} · ${r.intel.temperature}${r.intel.needArea ? ` · ${NEED_AREAS[r.intel.needArea]}` : ''}`, { kind: 'beelie_stage', stage: r.intel.stage, temperature: r.intel.temperature, intent: signals.intent });

  if (r.referred) {
    const c = r.referred.contact ?? '';
    // Outro responsável: vira contato da empresa (tabela contacts), sem sobrescrever o contato atual.
    await db.from('contacts').insert({
      owner_id: ownerId,
      company_id: company.id,
      name: r.referred.name,
      role: r.referred.role ?? null,
      email: c.includes('@') ? c : null,
      phone: c && !c.includes('@') ? c.replace(/\D/g, '') : null,
      source: 'conversa',
    }).then(() => undefined, () => undefined);
    // Indicado com telefone: o BEELIE já começa a prospectar a pessoa, citando quem indicou.
    const phone = c && !c.includes('@') ? c.replace(/\D/g, '') : '';
    const own = samePhone(phone, company.whatsapp) || samePhone(phone, company.phone);
    let prospecting = false;
    if (phone.length >= 10 && !own) {
      const referrer = lead.contact_name ? String(lead.contact_name).split(' ')[0] : null;
      const by = referrer ? `por ${referrer}, da ${nameOf(company)},` : `pela equipe da ${nameOf(company)},`;
      const note = `${r.referred.name} foi indicad${/a$/i.test(r.referred.name.split(' ')[0]) ? 'a' : 'o'} ${by} como responsável${r.referred.role ? ` (${r.referred.role})` : ''}. Na primeira mensagem, diga que ${referrer ?? 'a equipe'} passou o contato.`;
      const added = await addContacts(
        db,
        ownerId,
        [{ name: r.referred.name, company: nameOf(company), phone, email: null, city: company.city ?? null, role: r.referred.role ?? null, note }],
        new Date(at),
        { origin: `Indicação de ${nameOf(company)}`, via: `Indicad${/a$/i.test(r.referred.name.split(' ')[0]) ? 'a' : 'o'} na conversa com ${nameOf(company)}`, kind: 'referral', notePrefix: 'Indicação', campaignVia: `indicação de ${referrer ? `${referrer}, da ` : ''}${nameOf(company)}` },
      ).catch(() => null);
      const res = added?.results[0];
      if (res && added?.campaign && ['novo', 'existente', 'em_prospeccao'].includes(res.status)) {
        await log(db, ownerId, lead.id, 'lead_updated', res.status === 'em_prospeccao' ? `${r.referred.name} (indicado) já está em prospecção.` : `BEELIE vai falar com ${r.referred.name} (indicado na conversa), na campanha “${added.campaign.name}”.`, { kind: 'referral_prospect', referredLeadId: res.leadId });
        prospecting = true;
      }
    }
    // Indicado só com e-mail: o BEELIE manda o e-mail de apresentação na hora, citando quem indicou.
    if (!prospecting && c.includes('@')) {
      const sent = await sendReferralEmail(db, ownerId, lead, company, { name: r.referred.name, role: r.referred.role, email: c.trim().toLowerCase() }).catch((err) => {
        console.error('referral email', err instanceof Error ? err.message : String(err));
        return false;
      });
      if (sent) prospecting = true;
      // E-mail configurado mas fora do horário (ou falha passageira): a rotina do servidor envia depois.
      else if (await emailReady(db, ownerId)) prospecting = true;
    }
    if (!prospecting) await upsertReplyTask(db, ownerId, lead.id, {
      campaignId: camp?.id,
      title: `Falar com ${r.referred.name} (${nameOf(company)})`,
      description: `Indicada na conversa como responsável${r.referred.role ? ` (${r.referred.role})` : ''}.${c ? ` Contato: ${c}.` : ' Contato ainda não informado.'}`,
      ownerName: camp?.owner_name ?? lead.owner_name,
      dueAt: at,
    });
  }
  if (r.meetingReached) {
    if (!ADVANCED_STAGES.includes(lead.stage) && lead.stage !== 'reuniao') await setStage(db, lead.id, 'reuniao');
    const { data: open } = await db.from('tasks').select('id').eq('lead_id', lead.id).eq('status', 'aberta').ilike('title', 'Agendar reunião%').limit(1);
    if (!open?.length && !meetingTaskByDecision) {
      await createTask(db, ownerId, {
        leadId: lead.id,
        campaignId: camp?.id,
        title: `Agendar reunião com ${lead.contact_name || nameOf(company)}`,
        description: `O lead aceitou conversar. Combine o horário e confirme por ${lead.contact_name ? lead.contact_name.split(' ')[0] : 'mensagem'}.${r.intel.need ? ` Necessidade: ${r.intel.need}.` : ''}`,
        source: 'resposta',
        ownerName: camp?.owner_name ?? lead.owner_name,
        dueAt: at,
      });
    }
  }
  return r;
}

/** E-mails de campanha que não saíram porque a chave do Resend estava inválida. */
const KEY_FAILURE = 'Resend 401%';
const RESENT = 'reenvio: ';

/**
 * Reenvia os e-mails de campanha que falharam por chave inválida: a cadência volta para a etapa do
 * e-mail, que é escrito de novo pela IA (com o histórico real do lead) e sai dentro do limite diário.
 * Fica de fora quem respondeu, pediu para sair, saiu da cadência ou já recebeu e-mail nesse endereço.
 * A falha antiga é marcada ("reenvio: …") para não ser reenviada duas vezes.
 */
export async function resendFailedEmails(db: Db, now = new Date(), batch = 100): Promise<number> {
  if (!Deno.env.get('RESEND_API_KEY')) return 0;
  const { data } = await db
    .from('messages')
    .select('id, owner_id, lead_id, enrollment_id, step_index, recipient, failure_reason, created_at')
    .eq('channel', 'email')
    .eq('status', 'failed')
    .like('failure_reason', KEY_FAILURE)
    .not('enrollment_id', 'is', null)
    .order('created_at')
    .limit(batch);
  const rows = (data ?? []) as Row[];
  if (!rows.length) return 0;
  const mark = (m: Row, why: string) => db.from('messages').update({ failure_reason: `${RESENT}${why} | ${m.failure_reason}`.slice(0, 300) }).eq('id', m.id);
  let n = 0;
  const seen = new Set<string>();
  for (const m of rows) {
    const to = String(m.recipient ?? '').toLowerCase();
    const { data: e } = await db.from('enrollments').select('id, status, step_index, started_at, created_at').eq('id', m.enrollment_id).maybeSingle();
    if (!e || e.status !== 'ativa' || Number(e.step_index) < Number(m.step_index)) {
      await mark(m, 'cadência não está mais ativa');
      continue;
    }
    const [{ data: supp }, { data: replies }, { data: other }] = await Promise.all([
      db.from('suppression_list').select('id').eq('owner_id', m.owner_id).eq('kind', 'email').eq('value', to).limit(1),
      db.from('inbound_messages').select('id').eq('lead_id', m.lead_id).limit(1),
      db.from('messages').select('id').eq('owner_id', m.owner_id).eq('channel', 'email').eq('recipient', m.recipient).in('status', ['queued', 'sent', 'delivered', 'read', 'replied']).limit(1),
    ]);
    if (supp?.length) { await mark(m, 'pediu para não receber'); continue; }
    if (replies?.length) { await mark(m, 'lead já respondeu'); continue; }
    if (other?.length || seen.has(to)) { await mark(m, 'endereço já recebeu e-mail'); continue; }
    seen.add(to);
    await db.from('enrollments').update({ step_index: m.step_index, next_run_at: now.toISOString() }).eq('id', e.id);
    await mark(m, `etapa reaberta em ${now.toISOString().slice(0, 10)}`);
    n++;
  }
  return n;
}

// Edge Function `whatsapp-qr-inbound` — respostas recebidas no WhatsApp conectado por QR code.
// Chamada só pelo serviço de WhatsApp (Railway), com o header x-inbound-secret = WHATSAPP_INBOUND_SECRET.
// O serviço já filtrou: só chegam aqui mensagens de números que são leads do próprio usuário.
//
// Ações:
//   (padrão)     resposta do lead → grava, IA classifica, cadência para, IA escreve a próxima mensagem.
//                Se a resposta automática estiver ligada, devolve `auto` para o serviço enviar.
//   sent         o serviço enviou a resposta automática → marca como enviada.
//   auto_failed  o envio automático falhou → registra; a mensagem fica para você enviar.
//   unknown      número que não é lead escreveu: com a opção ligada e mensagem comercial, vira lead e segue como resposta.
// Publicar sem verificação de JWT: supabase functions deploy whatsapp-qr-inbound --no-verify-jwt

import { describeImageClaude, logRun } from '../_shared/ai/claude.ts';
import { adminClient, handleInbound, log, qrCampaignFallback, qrCampaignSent, upsertReplyTask } from '../_shared/automation/engine.ts';
import { inWindow } from '../_shared/automation/planner.ts';
import { looksAutomated, menuOptions } from '../_shared/automation/replies.ts';
import { navigate, type NavMode } from '../_shared/automation/menuNavDb.ts';
import { robotRedirect } from '../_shared/automation/robotContacts.ts';
import { DEFAULT_SEND_WINDOW, type SendWindow } from '../_shared/automation/types.ts';
import { timingSafeEqual } from '../_shared/channels/metaWhatsapp.ts';
import { handleOwnerMessage, leadAlert, ownerSettings, samePhone } from '../_shared/automation/ownerChat.ts';
import { handleUnknown } from '../_shared/automation/unknownInbound.ts';

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Máximo de respostas automáticas por lead em 24 h (evita conversa sem fim, inclusive com robôs). */
const MAX_AUTO_PER_DAY = 10;
/** Limite de respostas automáticas por lead em 1 hora. */
const MAX_AUTO_PER_HOUR = 5;
/** Intervalo mínimo entre duas respostas automáticas para o mesmo lead. */
const AUTO_GAP_MS = 45_000;

/**
 * Conversa encerrada: o lead pediu para não receber mensagens (ou está na lista de bloqueio),
 * foi marcado como sem interesse, ou o BEELIE já mandou a mensagem de despedida.
 */
export async function conversationClosed(db: Row, leadId: string): Promise<boolean> {
  const { data: lead } = await db.from('leads').select('owner_id, stage, companies(whatsapp, phone)').eq('id', leadId).maybeSingle();
  if (!lead) return false;
  if (lead.stage === 'nao_interessado') return true;
  const since = new Date(Date.now() - 90 * 864e5).toISOString();
  const { count: optOut } = await db.from('inbound_messages').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).eq('classification', 'opt_out').gte('received_at', since);
  if ((optOut ?? 0) > 0) return true;
  const week = new Date(Date.now() - 7 * 864e5).toISOString();
  const { count: bye } = await db.from('messages').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).like('template', 'IA — resposta sugerida (encerrar)%').not('sent_at', 'is', null).gte('sent_at', week);
  if ((bye ?? 0) > 0) return true;
  const phones = [lead.companies?.whatsapp, lead.companies?.phone].map((p: unknown) => String(p ?? '').replace(/\D/g, '').slice(-10)).filter((p: string) => p.length >= 8);
  if (!phones.length) return false;
  const { data: sup } = await db.from('suppression_list').select('value').eq('owner_id', lead.owner_id).eq('kind', 'phone');
  return ((sup ?? []) as Row[]).some((r) => phones.includes(String(r.value ?? '').replace(/\D/g, '').slice(-10)));
}
/** Intenções em que você precisa entrar: o BEELIE responde, e a tarefa continua aberta para você. */
const NEEDS_HUMAN = new Set(['confirmar_conversa', 'passar_para_vendedor']);
/** Lead pediu para falar por áudio (ex.: "manda um áudio", "prefiro áudio", "fala por áudio"). */
// Limites de palavra que entendem acentos (o \\b do JavaScript não reconhece "á").
const W = (re: string) => new RegExp(re.replace(/\\b/g, '(?<![\\p{L}\\p{N}])').replace(/\\e/g, '(?![\\p{L}\\p{N}])'), 'iu');
const AUDIO_WORD = '(?:[aá]udios?|voz)';
const ASKS_AUDIO = W(
  `\\b(?:me )?(?:mand|envi|grav|fal|explic|respond|cont)\\p{L}*\\e[^.?!]{0,30}\\b${AUDIO_WORD}\\e|\\bprefiro (?:um )?${AUDIO_WORD}\\e|\\b(?:por|em|via|num|no) ${AUDIO_WORD}\\e`,
);
/** Lead pediu texto (ex.: "não consigo ouvir", "manda por escrito", "prefiro texto"). */
const ASKS_TEXT = W(
  `\\bn[aã]o (?:consigo|posso|d[aá] pra) (?:ouvir|escutar)\\e|\\bpor escrito\\e|\\bescrev\\p{L}*\\e|\\bprefiro (?:texto|mensagem|escrito)\\e|\\b(?:mand|envi|respond)\\p{L}* (?:em|por) (?:texto|mensagem|escrito)\\e|\\bsem [aá]udio\\e`,
);

/**
 * Formato da resposta: o BEELIE digita. Só responde em áudio quando a ÚLTIMA mensagem do lead pede
 * ("manda um áudio", "fala por áudio"); a resposta seguinte já volta ao texto.
 * Lead mandar áudio não basta: ele entende o áudio e responde por escrito.
 * `configured` = 'audio' (opção "Áudio" nas configurações) faz responder sempre em áudio, salvo se o lead pedir texto.
 */
export function chooseFormat(recent: string[], configured: 'texto' | 'audio'): 'texto' | 'audio' {
  const last = (recent[0] ?? '').replace(/^\[Áudio transcrito\]\s*/i, '');
  if (ASKS_TEXT.test(last)) return 'texto';
  if (ASKS_AUDIO.test(last)) return 'audio';
  if (configured === 'audio' && recent.slice(1).some((b) => ASKS_TEXT.test(b.replace(/^\[Áudio transcrito\]\s*/i, '')))) return 'texto';
  return configured;
}

/**
 * Robô do outro lado? Última mensagem com cara de menu/atendimento automático:
 * - primeira vez na conversa (24 h): responde UMA vez, em texto (às vezes é a saudação antes de uma pessoa);
 * - de novo: para de responder sozinho (evita duas máquinas conversando).
 */
export function botDecision(recent: string[], lastIntent?: string): 'ok' | 'text' | 'stop' {
  const latestBot = (recent[0] && looksAutomated(recent[0])) || lastIntent === 'resposta_automatica';
  if (!latestBot) return 'ok';
  const earlier = recent.slice(1).filter((b) => looksAutomated(b)).length;
  return earlier >= 1 ? 'stop' : 'text';
}

const normText = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

/** A última mensagem do lead é igual a uma das anteriores (robô repetindo). Mensagens curtas ("ok", "sim") não contam. */
export function repeatsItself(recent: string[]): boolean {
  const last = normText(recent[0] ?? '');
  if (last.length < 25) return false;
  return recent.slice(1, 4).some((b) => normText(b) === last);
}

/** O lead respondeu em até 8 segundos depois do BEELIE duas vezes seguidas: é máquina. */
export function answersInstantly(inbound: { received_at?: unknown }[], sent: { sent_at?: unknown }[]): boolean {
  const outs = sent.map((r) => new Date(String(r.sent_at)).getTime()).filter((t) => !Number.isNaN(t));
  let fast = 0;
  for (const r of inbound.slice(0, 4)) {
    const at = new Date(String(r.received_at)).getTime();
    const prev = outs.filter((t) => t <= at).sort((a, b) => b - a)[0];
    if (prev !== undefined && at - prev <= 8000) fast++;
  }
  return fast >= 2;
}

/** Horário em que o BEELIE responde quem escreveu (hora de Brasília), todos os dias. */
const REPLY_WINDOW = { startHour: 8, endHour: 21 };

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Método não permitido', { status: 405 });
  const secret = Deno.env.get('WHATSAPP_INBOUND_SECRET');
  if (!secret || !timingSafeEqual(req.headers.get('x-inbound-secret') ?? '', secret)) return new Response('Não autorizado', { status: 401 });

  let b: Row;
  try {
    b = await req.json();
  } catch {
    return new Response('JSON inválido', { status: 400 });
  }
  const ownerId = String(b.ownerId ?? '');
  if (!UUID.test(ownerId)) return new Response('Dados inválidos', { status: 400 });
  const db = adminClient();

  // Leitura de imagem com o Claude (o serviço do WhatsApp manda quando a OpenAI não está disponível).
  if (b.action === 'vision') {
    const image = typeof b.image === 'string' ? b.image : '';
    if (!image || image.length > 8_000_000) return new Response('Imagem inválida', { status: 400 });
    const started = Date.now();
    try {
      const r = await describeImageClaude(image, String(b.mimetype ?? 'image/jpeg'), typeof b.caption === 'string' ? b.caption : undefined);
      await logRun(db, ownerId, 'describeImage', started, 'ok', r.usage);
      return Response.json({ ok: true, text: r.text });
    } catch (err) {
      await logRun(db, ownerId, 'describeImage', started, 'error', {});
      console.error('vision', err instanceof Error ? err.message : String(err));
      return Response.json({ ok: false, error: 'falha na leitura' }, { status: 502 });
    }
  }

  // Mensagem do dono (o seu WhatsApp pessoal) para o BEELIE: pedido, contato para prospectar ou relatório.
  if (b.action === 'owner') {
    const body = typeof b.body === 'string' ? b.body.slice(0, 4000) : '';
    const from = String(b.from ?? '').replace(/\D/g, '').slice(0, 20);
    const s = await ownerSettings(db, ownerId);
    // Confere de novo aqui: só os números salvos em Configurações falam com o BEELIE como dono.
    if (!s.phones.some((p) => samePhone(p, from))) return new Response('Não autorizado', { status: 403 });
    if (!body.trim()) return Response.json({ ok: true, reply: null });
    try {
      const history = typeof b.history === 'string' ? b.history.slice(0, 3000) : undefined;
      return Response.json({ ok: true, reply: await handleOwnerMessage(db, ownerId, body, new Date(), history) });
    } catch (err) {
      console.error('owner', err instanceof Error ? err.message : String(err));
      return Response.json({ ok: true, reply: 'Tive um problema para fazer isso agora. Tente de novo em alguns minutos.' });
    }
  }

  if (b.action === 'unknown') {
    const body = typeof b.body === 'string' ? b.body.slice(0, 4000) : '';
    const from = String(b.from ?? '').replace(/\D/g, '').slice(0, 20);
    if (!body.trim() || !from) return new Response('Dados inválidos', { status: 400 });
    try {
      const r = await handleUnknown(db, ownerId, from, body, typeof b.name === 'string' ? b.name : undefined);
      // Não comercial: nada é gravado (a mensagem pessoal não fica no sistema).
      if (!r.leadId) return Response.json({ ok: true, leadId: null });
      const result: Row | null = await handleInbound(db, {
        ownerId,
        leadId: r.leadId,
        channel: 'whatsapp',
        from,
        body,
        externalId: typeof b.externalId === 'string' && b.externalId ? `qr:${b.externalId.slice(0, 100)}` : undefined,
        receivedAt: typeof b.receivedAt === 'string' ? b.receivedAt : undefined,
        deferTask: true,
      });
      const task = (result?.task as { title?: string } | null)?.title ?? null;
      const auto = await decideAndTask(db, ownerId, r.leadId, result);
      await tagSlot(db, ownerId, b, auto?.messageId);
      const notify = await leadAlert(db, ownerId, r.leadId, { category: result?.category, summary: result?.summary, taskTitle: task }).catch(() => null);
      return Response.json({ ok: true, leadId: r.leadId, created: r.created, auto, notify });
    } catch (err) {
      console.error('unknown', err instanceof Error ? err.message : String(err));
      return Response.json({ error: 'Falha ao registrar o contato.' }, { status: 500 });
    }
  }

  const leadId = String(b.leadId ?? '');
  if (!UUID.test(leadId)) return new Response('Dados inválidos', { status: 400 });
  // O lead precisa ser do mesmo usuário da sessão de WhatsApp.
  const { data: lead } = await db.from('leads').select('id').eq('id', leadId).eq('owner_id', ownerId).maybeSingle();
  if (!lead) return new Response('Lead não encontrado', { status: 404 });

  try {
    if (b.action === 'sent') return Response.json(await markAutoSent(db, ownerId, leadId, b));
    if (b.action === 'campaign_sent' || b.action === 'campaign_failed') {
      const messageId = String(b.messageId ?? '');
      if (!UUID.test(messageId)) return new Response('Dados inválidos', { status: 400 });
      const ok =
        b.action === 'campaign_sent'
          ? await qrCampaignSent(db, ownerId, messageId, typeof b.externalId === 'string' ? b.externalId.slice(0, 100) : null, String(b.to ?? '').replace(/\D/g, '') || null)
          : await qrCampaignFallback(db, ownerId, messageId, String(b.error ?? 'erro no envio'));
      return Response.json({ ok });
    }
    if (b.action === 'auto_failed') {
      const why = String(b.error ?? 'erro').slice(0, 200);
      await log(db, ownerId, leadId, 'message_failed', `Resposta automática não enviada: ${why}. A mensagem ficou pronta para você enviar.`, { messageId: b.messageId });
      const name = await companyName(db, leadId);
      await upsertReplyTask(db, ownerId, leadId, { title: `Responder ${name}`, description: `O BEELIE não conseguiu enviar a resposta (${why}). A mensagem está pronta no perfil do lead (Gerar abordagem).`, dueAt: new Date().toISOString() });
      return Response.json({ ok: true });
    }

    const body = typeof b.body === 'string' ? b.body.slice(0, 4000) : '';
    const from = String(b.from ?? '').replace(/\D/g, '').slice(0, 20);
    if (!body.trim() || !from) return new Response('Dados inválidos', { status: 400 });
    const result: Row | null = await handleInbound(db, {
      ownerId,
      leadId,
      channel: 'whatsapp',
      from,
      body,
      externalId: typeof b.externalId === 'string' && b.externalId ? `qr:${b.externalId.slice(0, 100)}` : undefined,
      receivedAt: typeof b.receivedAt === 'string' ? b.receivedAt : undefined,
      deferTask: true,
    });
    const task = (result?.task as { title?: string } | null)?.title ?? null;
    const auto = await decideAndTask(db, ownerId, leadId, result);
    await tagSlot(db, ownerId, b, auto?.messageId);
    // Lead em potencial: aviso para o seu WhatsApp (o serviço envia).
    const notify = await leadAlert(db, ownerId, leadId, { category: result?.category, summary: result?.summary, taskTitle: task }).catch(() => null);
    return Response.json({ ok: true, auto, notify });
  } catch (err) {
    console.error('inbound', err instanceof Error ? err.message : String(err));
    return Response.json({ error: 'Falha ao registrar a resposta.' }, { status: 500 });
  }
});

/** Por qual número de WhatsApp a mensagem chegou (e a resposta automática vai sair). Sem a coluna, nada acontece. */
async function tagSlot(db: Row, ownerId: string, b: Row, autoMessageId?: string) {
  const slot = typeof b.waSlot === 'string' && /^[a-z0-9_-]{1,24}$/.test(b.waSlot) ? b.waSlot : null;
  if (!slot) return;
  const ext = typeof b.externalId === 'string' && b.externalId ? `qr:${b.externalId.slice(0, 100)}` : null;
  if (ext) await db.from('inbound_messages').update({ wa_slot: slot }).eq('owner_id', ownerId).eq('external_id', ext).then(() => undefined, () => undefined);
  if (autoMessageId) await db.from('messages').update({ wa_slot: slot }).eq('id', autoMessageId).eq('owner_id', ownerId).then(() => undefined, () => undefined);
}

type AutoReply = { messageId: string; body: string; intent: string; format: 'texto' | 'audio'; voice: string; delaySec: number };
type Skip = 'off' | 'horario' | 'limite' | 'robo' | 'encerrada' | 'seguida' | 'navegacao';

async function companyName(db: Row, leadId: string): Promise<string> {
  const { data } = await db.from('leads').select('companies(legal_name, trade_name)').eq('id', leadId).maybeSingle();
  const c = data?.companies;
  return (c?.trade_name || c?.legal_name || 'o lead') as string;
}

/**
 * Responde sozinho? E só cria tarefa quando você precisa entrar: pedido de orçamento ou reunião,
 * pedido para o vendedor, sem resposta pronta, resposta automática desligada/fora do horário/limite,
 * ou robô do outro lado. Conversa que o BEELIE está tocando fica só no histórico.
 */
export async function decideAndTask(db: Row, ownerId: string, leadId: string, result: Row | null): Promise<AutoReply | null> {
  if (!result) return null;
  // Robô que indica outro canal ("para reuniões, use direcao@..."): o BEELIE manda e-mail para lá,
  // não insiste no WhatsApp e não cria tarefa (vale mesmo fora do horário ou com a resposta automática desligada).
  const text = String(result.body ?? '');
  if (looksAutomated(text) && menuOptions(text).length < 2 && (await robotRedirect(db, ownerId, leadId, text).catch(() => false))) return null;
  const s = result.suggestion as { id: string; body: string; intent: string } | null;
  const decision: AutoReply | Skip | null = s ? await autoDecision(db, ownerId, leadId, s, result) : null;
  const auto = decision && typeof decision === 'object' ? decision : null;
  const task = result.task as { title: string; description: string; campaignId: string | null; ownerName: string | null; dueAt: string } | null;

  // Robô do outro lado: o BEELIE para e fica só no histórico do lead (sem tarefa: quase nunca vale a pena).
  if (decision === 'robo' || decision === 'encerrada' || decision === 'seguida' || decision === 'navegacao') return null;
  // Fora do horário: o BEELIE responde ao abrir o horário (rotina de 5 em 5 min). Tarefa só se for ponto de decisão.
  if (decision === 'horario' && !['orcamento', 'reuniao'].includes(String(result.category)) && !NEEDS_HUMAN.has(String(s?.intent ?? ''))) return null;
  if (!task) return auto;
  // Mensagem de robô (boas-vindas, horário de atendimento): o BEELIE tenta chegar numa pessoa; sem tarefa.
  if (looksAutomated(String(result.body ?? ''))) return auto;
  const human =
    !auto ||
    ['orcamento', 'reuniao'].includes(String(result.category)) ||
    NEEDS_HUMAN.has(String(s?.intent ?? '')) ||
    s?.intent === 'passar_para_vendedor';
  if (human) await upsertReplyTask(db, ownerId, leadId, task);
  return auto;
}

/** Decide se o BEELIE responde sozinho: ligado nas configurações, dentro do horário e do limite diário. */
async function autoDecision(db: Row, ownerId: string, leadId: string, s: { id: string; body: string; intent: string }, result: Row): Promise<AutoReply | Skip> {
  const lastIntent = result.beelie?.lastIntent as string | undefined;
  const { data: cfg } = await db.from('assistant_settings').select('auto_reply, reply_format, voice, menu_mode, menu_max_steps').eq('owner_id', ownerId).maybeSingle().then(
    (r: { data: Row | null }) => r,
    () => ({ data: null }),
  );
  if (cfg && cfg.auto_reply === false) return 'off';

  // Pediu para parar, não tem interesse ou o BEELIE já se despediu: não responde mais sozinho (opt-out/LGPD).
  if (await conversationClosed(db, leadId)) {
    const day = new Date(Date.now() - 864e5).toISOString();
    const { count: noted } = await db.from('lead_activities').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).eq('payload->>reason', 'encerrada').gte('created_at', day);
    if (!noted) await log(db, ownerId, leadId, 'lead_updated', 'O lead pediu para parar ou não tem interesse: o BEELIE não responde mais sozinho. Se quiser retomar, responda você mesmo.', { kind: 'auto_reply_skipped', reason: 'encerrada' });
    // Navegação em andamento também termina (recusa/opt-out é respeitado).
    await db.from('chatbot_navigations').update({ next_action: 'O contato pediu para parar ou recusou', closed_at: new Date().toISOString() }).eq('lead_id', leadId).is('closed_at', null).then(() => undefined, () => undefined);
    return 'encerrada';
  }
  // Quem puxou a conversa foi o lead: a janela de resposta é mais ampla que a das campanhas
  // (começa mais cedo e vai até 21h, todos os dias), mas nunca de madrugada.
  const { data: p } = await db.from('profiles').select('send_window').eq('id', ownerId).maybeSingle();
  const campaign: SendWindow = (p?.send_window as SendWindow) ?? DEFAULT_SEND_WINDOW;
  const window: SendWindow = { startHour: Math.min(campaign.startHour, REPLY_WINDOW.startHour), endHour: Math.max(campaign.endHour, REPLY_WINDOW.endHour), weekdaysOnly: false };
  if (!inWindow(new Date(), window)) {
    await log(db, ownerId, leadId, 'lead_updated', `Fora do horário de resposta (${window.startHour}h às ${window.endHour}h): o BEELIE responde sozinho assim que abrir o horário (a resposta já está pronta).`, { kind: 'auto_reply_skipped', reason: 'fora_do_horario', messageId: s.id, deferred: true });
    return 'horario';
  }
  const since = new Date(Date.now() - 864e5).toISOString();
  const { count } = await db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('lead_id', leadId)
    .eq('provider', 'whatsapp_qr')
    .like('template', 'IA — resposta sugerida%')
    .gte('sent_at', since);
  if ((count ?? 0) >= MAX_AUTO_PER_DAY) {
    await log(db, ownerId, leadId, 'lead_updated', `Limite de ${MAX_AUTO_PER_DAY} respostas automáticas em 24 h atingido: assuma a conversa.`, { kind: 'auto_reply_skipped', reason: 'limite' });
    return 'limite';
  }
  // Menu de atendimento automático: o BEELIE navega até uma pessoa (estado salvo em chatbot_navigations).
  const mode: NavMode = cfg?.menu_mode === 'supervisionado' || cfg?.menu_mode === 'desligado' ? cfg.menu_mode : 'automatico';
  const nav = await navigate(db, ownerId, leadId, { draftId: s.id, text: String(result.body ?? ''), intel: result.beelie, mode, maxSteps: Number(cfg?.menu_max_steps) || 5 });
  if (nav.kind === 'send') {
    const menu = nav.template === 'menu';
    return { messageId: nav.messageId, body: nav.body, intent: menu ? 'menu' : 'abordagem_humana', format: 'texto', voice: 'cedar', delaySec: menu ? 3 + Math.floor(Math.random() * 5) : 10 + Math.floor(Math.random() * 16) };
  }
  if (nav.kind === 'skip') return 'navegacao';

  // Saudação de robô sem menu: espera um pouco; se o menu chegar logo depois, a resposta sai por ele.
  if (looksAutomated(String(result.body ?? ''))) {
    await new Promise((r) => setTimeout(r, 6000));
    const { data: newest } = await db.from('inbound_messages').select('id').eq('lead_id', leadId).eq('channel', 'whatsapp').order('received_at', { ascending: false }).limit(1);
    if (newest?.[0]?.id && result.id && newest[0].id !== result.id) return 'seguida';
  }

  // Várias mensagens seguidas do lead: uma resposta só (evita o BEELIE mandar duas respostas em sequência).
  const { data: lastAuto } = await db
    .from('messages')
    .select('sent_at')
    .eq('lead_id', leadId)
    .eq('provider', 'whatsapp_qr')
    .like('template', 'IA — resposta sugerida%')
    .not('sent_at', 'is', null)
    .order('sent_at', { ascending: false })
    .limit(1);
  if (lastAuto?.[0]?.sent_at && Date.now() - new Date(lastAuto[0].sent_at).getTime() < AUTO_GAP_MS) return 'seguida';

  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const { data: lastHour } = await db
    .from('messages')
    .select('sent_at, template')
    .eq('lead_id', leadId)
    .eq('provider', 'whatsapp_qr')
    .like('template', 'IA — resposta sugerida%')
    .gte('sent_at', hourAgo)
    .order('sent_at', { ascending: false });
  const hourRows = (lastHour ?? []) as Row[];
  // Respostas de menu (só o número) não contam no limite por hora; o limite de 24 h continua valendo.
  if (hourRows.filter((r) => !String(r.template ?? '').includes('(menu)')).length >= MAX_AUTO_PER_HOUR) {
    await log(db, ownerId, leadId, 'lead_updated', `Limite de ${MAX_AUTO_PER_HOUR} respostas automáticas em 1 hora atingido: assuma a conversa.`, { kind: 'auto_reply_skipped', reason: 'limite' });
    return 'limite';
  }
  // Últimas mensagens do lead (mais recente primeiro): pedidos de áudio/texto valem para a conversa.
  const { data: recent } = await db
    .from('inbound_messages')
    .select('body, received_at')
    .eq('lead_id', leadId)
    .eq('channel', 'whatsapp')
    .gte('received_at', since)
    .order('received_at', { ascending: false })
    .limit(6);
  const recentRows = (recent ?? []) as Row[];
  const bodies = recentRows.map((r) => String(r.body ?? ''));

  // Robô repetindo a mesma mensagem, ou respondendo em segundos duas vezes seguidas: para.
  if (repeatsItself(bodies) || answersInstantly(recentRows, hourRows)) {
    const { count: noted } = await db.from('lead_activities').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).eq('payload->>reason', 'robo').gte('created_at', since);
    if (!noted) await log(db, ownerId, leadId, 'lead_updated', 'Do outro lado é um atendimento automático (robô): o BEELIE parou de responder sozinho. Fale com a empresa por outro caminho ou responda o menu você mesmo.', { kind: 'auto_reply_skipped', reason: 'robo' });
    return 'robo';
  }

  // Atendimento automático (robô) do outro lado: o Beelie não fica conversando com outra máquina.
  const bot = botDecision(bodies, lastIntent);
  if (bot === 'stop') {
    const { count: noted } = await db.from('lead_activities').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).eq('payload->>reason', 'robo').gte('created_at', since);
    if (!noted) await log(db, ownerId, leadId, 'lead_updated', 'Do outro lado é um atendimento automático (robô): o BEELIE parou de responder sozinho. Fale com a empresa por outro caminho ou responda o menu você mesmo.', { kind: 'auto_reply_skipped', reason: 'robo' });
    return 'robo';
  }
  // O BEELIE digita; voz só quando o lead pede (a opção antiga "Áudio" das configurações não força mais voz).
  const format = bot === 'text' ? 'texto' : chooseFormat(bodies, 'texto');
  return {
    messageId: s.id,
    body: s.body,
    intent: s.intent,
    format,
    voice: typeof cfg?.voice === 'string' ? cfg.voice : 'cedar',
    // Atraso natural, como alguém que leu e respondeu.
    delaySec: 10 + Math.floor(Math.random() * 16),
  };
}

async function markAutoSent(db: Row, ownerId: string, leadId: string, b: Row) {
  const messageId = String(b.messageId ?? '');
  if (!UUID.test(messageId)) return { ok: false };
  const at = new Date().toISOString();
  const { data: msg } = await db
    .from('messages')
    .update({ status: 'sent', provider: 'whatsapp_qr', external_id: typeof b.externalId === 'string' ? b.externalId.slice(0, 100) : null, recipient: String(b.to ?? '').replace(/\D/g, '') || null, sent_at: at, ...(typeof b.waSlot === 'string' && /^[a-z0-9_-]{1,24}$/.test(b.waSlot) ? { wa_slot: b.waSlot } : {}) })
    .eq('id', messageId)
    .eq('owner_id', ownerId)
    .eq('status', 'draft')
    .select('id, template')
    .maybeSingle();
  if (!msg) return { ok: false };
  await db.from('leads').update({ last_contact_at: at }).eq('id', leadId);
  const audio = b.format === 'audio';
  await log(db, ownerId, leadId, 'message_sent', `O BEELIE respondeu automaticamente${audio ? ' (áudio)' : ''}`, { messageId, channel: 'whatsapp', status: 'Enviado pelo BEELIE', provider: 'whatsapp_qr' });
  // Conversa seguindo: a tarefa "Responder" é concluída, exceto quando você precisa entrar (reunião aceita ou pedido para o vendedor).
  const intent = String(b.intent ?? /\(([^)]+)\)/.exec(String(msg.template ?? ''))?.[1] ?? '');
  if (!NEEDS_HUMAN.has(intent)) {
    // Tarefas de "responder" são concluídas; agendar reunião e falar com quem foi indicado continuam com você.
    await db
      .from('tasks')
      .update({ status: 'concluida', done_at: at })
      .eq('lead_id', leadId)
      .eq('owner_id', ownerId)
      .eq('source', 'resposta')
      .eq('status', 'aberta')
      .not('title', 'ilike', 'Agendar reunião%')
      .not('title', 'ilike', 'Falar com%')
      .not('title', 'ilike', 'Enviar orçamento%')
      .not('title', 'ilike', 'Atendimento automático%');
  }
  return { ok: true };
}

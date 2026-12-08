// Edge Function `hub` — integração com o Oxyhub (painel único dos sistemas Oxycom).
// Só ACRESCENTA: não altera tabelas, telas nem o login atual do Lead Hunter.
//
// O Oxyhub chama esta função do servidor dele, com o cabeçalho x-hub-secret, para:
//   { action: "pendencias", email }        → o que essa pessoa tem para fazer no Lead Hunter
//   { action: "acesso", email, para? }     → um link de acesso de uso único (a pessoa entra já logada)
//   { action: "eventos", email, from, to } → atividades com data para o OxyCalendar (somente leitura)
//   { action: "crescimento", email, months } → séries mensais (leads novos, responderam, reuniões, clientes) da conta
//   { action: "membros", email }            → quem tem acesso à conta e com que papel (somente leitura)
//   { action: "acesso_opcoes", email }      → papéis possíveis (para a tela "Pessoas e acessos" do Oxyhub)
//   { action: "avisar", email, canal, para, ... } → convite/lembrete de agenda do OxyCalendar por e-mail (Resend)
//       ou WhatsApp (API oficial, template WHATSAPP_AGENDA_TEMPLATE). Só a pedido de quem criou o compromisso.
//   { action: "definir_acesso", email, alvo, nome?, papel } → inclui, muda o papel ou tira (papel null) alguém da equipe.
//       Só para o dono ou administradores. Quem sai tem o login bloqueado (nada é apagado).
//
// Secrets (Supabase → Edge Functions → Secrets):
//   HUB_SECRET  o mesmo valor de LEAD_HUB_SECRET no Oxyhub (32+ caracteres)
//   SITE_URL    endereço do Lead Hunter (ex.: https://lead-hunter.vercel.app)
// Publicar com "Verify JWT" desligado: a proteção é o x-hub-secret.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { hasResend, sendEmail } from '../_shared/channels/resend.ts';
import { hasWhatsapp, sendWhatsapp } from '../_shared/channels/metaWhatsapp.ts';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});
const SECRET = Deno.env.get('HUB_SECRET') ?? '';
const SITE = (Deno.env.get('SITE_URL') ?? '').replace(/\/+$/, '');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** Texto UTF-8 → base64 (anexos de e-mail). */
function b64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function userByEmail(email: string) {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit;
    if (data.users.length < 200) return null;
  }
  return null;
}

/** Fim do dia de hoje no horário de Brasília, em UTC. */
function endOfTodayBrasilia() {
  const now = new Date(Date.now() - 3 * 3600_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23 + 3, 59, 59)).toISOString();
}


const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Início do dia (Brasília) em UTC. */
const dayStartUtc = (day: string) => `${day}T03:00:00.000Z`;
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const safeInner = (p: unknown) => (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') ? p : null);


/** Mês (AAAA-MM) de um instante no horário de Brasília. */
const monthBR = (iso: string) => new Date(new Date(iso).getTime() - 3 * 3600_000).toISOString().slice(0, 7);
function lastMonths(n: number) {
  const now = new Date(Date.now() - 3 * 3600_000);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}
/** Lê todas as linhas (páginas de 1000) de uma consulta simples. */
// deno-lint-ignore no-explicit-any
async function allRows(build: (from: number, to: number) => any) {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < 50; page++) {
    const { data, error } = await build(page * 1000, page * 1000 + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

/** Crescimento comercial mês a mês, só com dados registrados (nada estimado). */
async function crescimento(owner: string, months: number) {
  const keys = lastMonths(months);
  const since = `${keys[0]}-01T03:00:00.000Z`;
  const [leads, moves] = await Promise.all([
    allRows((a, b) => admin.from('leads').select('created_at').eq('owner_id', owner).gte('created_at', since).range(a, b)),
    allRows((a, b) =>
      admin.from('lead_activities').select('lead_id, created_at, payload').eq('owner_id', owner).eq('type', 'stage_changed').gte('created_at', since).range(a, b),
    ),
  ]);
  const zero = () => Object.fromEntries(keys.map((k) => [k, 0])) as Record<string, number>;
  const novos = zero(), responderam = zero(), reunioes = zero(), clientes = zero();
  for (const l of leads) {
    const k = monthBR(String(l.created_at));
    if (k in novos) novos[k]++;
  }
  const seen = new Set<string>();
  for (const m of moves) {
    const k = monthBR(String(m.created_at));
    // deno-lint-ignore no-explicit-any
    const to = String((m.payload as any)?.to ?? '');
    const bucket = to === 'respondeu' || to === 'interessado' ? responderam : to === 'reuniao' ? reunioes : to === 'cliente' ? clientes : null;
    const key = `${m.lead_id}:${bucket === responderam ? 'respondeu' : to}`; // cada lead conta uma vez por etapa
    if (!bucket || !(k in bucket) || seen.has(key)) continue;
    seen.add(key);
    bucket[k]++;
  }
  return keys.map((k) => ({ month: k, leads_novos: novos[k], responderam: responderam[k], reunioes: reunioes[k], clientes: clientes[k] }));
}

/** Eventos para o OxyCalendar: só o que tem data, horário ou prazo (nunca cada mensagem). */
async function eventos(owner: string, from: string, to: string) {
  const start = dayStartUtc(from);
  const end = dayStartUtc(addDays(to, 1));
  const now = new Date().toISOString();
  const [tasks, camps] = await Promise.all([
    admin
      .from('tasks')
      .select('id, lead_id, campaign_id, title, description, owner_name, due_at, status, source, action_url, created_at, done_at, leads(company_id, companies(legal_name, trade_name))')
      .eq('owner_id', owner)
      .not('due_at', 'is', null)
      .gte('due_at', start)
      .lt('due_at', end)
      .order('due_at')
      .limit(1000),
    admin
      .from('campaigns')
      .select('id, name, objective, owner_name, status, channel, scheduled_at, started_at, finished_at, updated_at')
      .eq('owner_id', owner)
      .limit(500),
  ]);
  if (tasks.error) throw tasks.error;
  if (camps.error) throw camps.error;

  const SOURCE_LABEL: Record<string, string> = { manual: 'Tarefa comercial', cadencia: 'Follow-up de cadência', resposta: 'Retorno ao lead' };
  const out: Record<string, unknown>[] = [];
  for (const t of tasks.data ?? []) {
    // deno-lint-ignore no-explicit-any
    const company = (t as any).leads?.companies;
    const open = t.status === 'aberta';
    out.push({
      source_record_id: t.id,
      kind: 'tarefa',
      kind_label: SOURCE_LABEL[t.source] ?? 'Tarefa comercial',
      title: t.title,
      description: t.description,
      start_at: t.due_at,
      end_at: null,
      all_day: false,
      client_id: t.lead_id,
      client_name: company ? company.trade_name || company.legal_name : null,
      responsible_user_id: owner,
      responsible_name: t.owner_name,
      status: open ? (t.due_at < now ? 'Vencida' : 'Pendente') : 'Concluída',
      status_tone: open ? (t.due_at < now ? 'changes' : 'awaiting') : 'approved',
      overdue: open && t.due_at < now,
      derived: false,
      source_path: safeInner(t.action_url) ?? (t.lead_id ? `/leads/${t.lead_id}` : '/tarefas'),
      updated_at: t.done_at ?? t.created_at,
    });
  }
  const CAMP: Record<string, [string, string]> = {
    rascunho: ['Rascunho', 'draft'],
    agendada: ['Agendada', 'awaiting'],
    ativa: ['Ativa', 'primary'],
    pausada: ['Pausada', 'draft'],
    finalizada: ['Finalizada', 'muted'],
  };
  for (const c of camps.data ?? []) {
    const [label, tone] = CAMP[c.status] ?? [c.status, 'primary'];
    const marks: [string, string, string | null][] = [
      ['campanha_inicio', c.status === 'agendada' ? 'Início programado da campanha' : 'Início da campanha', c.started_at ?? c.scheduled_at],
      ['campanha_fim', 'Fim da campanha', c.finished_at],
    ];
    for (const [kind, kindLabel, at] of marks) {
      if (!at || at < start || at >= end) continue;
      out.push({
        source_record_id: c.id,
        kind,
        kind_label: kindLabel,
        title: c.name,
        description: c.objective || null,
        start_at: at,
        end_at: null,
        all_day: false,
        client_id: null,
        client_name: null,
        responsible_user_id: owner,
        responsible_name: c.owner_name,
        status: label,
        status_tone: tone,
        overdue: false,
        derived: false,
        source_path: `/campanhas/${c.id}`,
        updated_at: c.updated_at,
      });
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);
  if (SECRET.length < 32 || !sameSecret(req.headers.get('x-hub-secret') ?? '', SECRET)) return json({ error: 'forbidden' }, 403);

  let body: { action?: string; email?: string; para?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'JSON inválido' }, 400);
  }
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'E-mail inválido' }, 400);

  const user = await userByEmail(email);
  if (!user) return json({ access: false });

  // Conta em uso: a do dono, para quem é da equipe
  const { data: tm } = await admin.from('team_members').select('owner_id, role').eq('user_id', user.id).maybeSingle();
  const owner = tm?.owner_id ?? user.id;
  const isAdmin = !tm || tm.role === 'admin';

  if (body.action === 'acesso_opcoes') {
    if (!isAdmin) return json({ access: true, error: 'Somente administradores.' }, 403);
    return json({
      access: true,
      roles: [
        { value: 'admin', label: 'Administrador' },
        { value: 'vendedor', label: 'Vendedor' },
        { value: 'leitura', label: 'Somente leitura' },
      ],
    });
  }

  if (body.action === 'definir_acesso') {
    if (!isAdmin) return json({ access: true, error: 'Somente administradores.' }, 403);
    // deno-lint-ignore no-explicit-any
    const b = body as any;
    const alvo = String(b.alvo ?? '').trim().toLowerCase();
    const nome = typeof b.nome === 'string' ? b.nome.trim().slice(0, 80) : '';
    const papel = b.papel === null ? null : String(b.papel ?? '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(alvo)) return json({ access: true, error: 'E-mail inválido.' }, 400);
    if (papel !== null && !['admin', 'vendedor', 'leitura'].includes(papel)) return json({ access: true, error: 'Papel inválido.' }, 400);
    const { data: ownerUser } = await admin.auth.admin.getUserById(owner);
    if ((ownerUser?.user?.email ?? '').toLowerCase() === alvo) return json({ access: true, error: 'O dono da conta não pode ser alterado por aqui.' }, 400);
    let target = await userByEmail(alvo);
    if (papel === null) {
      if (target) {
        await admin.from('team_members').delete().eq('owner_id', owner).eq('user_id', target.id);
        await admin.auth.admin.updateUserById(target.id, { ban_duration: '876000h' }).catch(() => undefined);
      }
      await admin.from('team_invites').delete().eq('owner_id', owner).eq('email', alvo);
      return json({ access: true, ok: true });
    }
    if (!target) {
      // Login só pelo Oxyhub: a conta nasce confirmada e sem senha (entra pelo link de uso único do Hub).
      const { data: created, error } = await admin.auth.admin.createUser({ email: alvo, email_confirm: true, user_metadata: nome ? { full_name: nome } : {} });
      if (error || !created?.user) return json({ access: true, error: `Não foi possível criar o acesso: ${error?.message ?? 'erro'}` }, 500);
      target = created.user;
    } else if ((target as { banned_until?: string }).banned_until) {
      await admin.auth.admin.updateUserById(target.id, { ban_duration: 'none' }).catch(() => undefined);
    }
    if (target.id === owner) return json({ access: true, error: 'O dono da conta não pode ser alterado por aqui.' }, 400);
    const { data: other } = await admin.from('team_members').select('owner_id').eq('user_id', target.id).maybeSingle();
    if (other && other.owner_id !== owner) return json({ access: true, error: 'Esse e-mail já faz parte de outra conta do OxySDR.' }, 409);
    const { error: upErr } = await admin
      .from('team_members')
      .upsert({ user_id: target.id, owner_id: owner, role: papel, email: alvo, ...(nome ? { name: nome } : {}) }, { onConflict: 'user_id' });
    if (upErr) return json({ access: true, error: upErr.message }, 500);
    await admin.from('team_invites').delete().eq('owner_id', owner).eq('email', alvo);
    return json({ access: true, ok: true });
  }

  if (body.action === 'acesso') {
    if (!SITE) return json({ error: 'SITE_URL não configurado' }, 500);
    const para = typeof body.para === 'string' && body.para.startsWith('/') && !body.para.startsWith('//') ? body.para : '/';
    // Quem saiu da equipe fica bloqueado: não gera acesso.
    // Quem foi liberado e ainda não aceitou o convite por e-mail entra pelo login único (o e-mail é confirmado aqui).
    // deno-lint-ignore no-explicit-any
    const u = user as any;
    if (u.banned_until && new Date(u.banned_until).getTime() > Date.now()) return json({ access: false });
    if (!u.email_confirmed_at) await admin.auth.admin.updateUserById(user.id, { email_confirm: true }).catch(() => undefined);
    const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email, options: { redirectTo: SITE + para } });
    if (error || !data?.properties?.action_link) return json({ error: error?.message ?? 'Não foi possível gerar o acesso' }, 500);
    return json({ access: true, url: data.properties.action_link });
  }

  if (body.action === 'eventos') {
    // deno-lint-ignore no-explicit-any
    const { from, to } = body as any;
    if (!DAY_RE.test(String(from)) || !DAY_RE.test(String(to)) || to < from) return json({ error: 'Período inválido' }, 400);
    try {
      return json({ access: true, events: await eventos(owner, from, to) });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : 'Erro ao ler eventos' }, 500);
    }
  }

  if (body.action === 'crescimento') {
    // deno-lint-ignore no-explicit-any
    const months = Math.min(24, Math.max(3, Number((body as any).months) || 12));
    try {
      return json({ access: true, series: await crescimento(owner, months) });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : 'Erro ao ler o crescimento' }, 500);
    }
  }

  if (body.action === 'membros') {
    const [{ data: team }, { data: ownerUser }] = await Promise.all([
      admin.from('team_members').select('email, name, role').eq('owner_id', owner),
      admin.auth.admin.getUserById(owner),
    ]);
    const ROLE: Record<string, string> = { admin: 'Administrador', vendedor: 'Vendedor', leitura: 'Somente leitura' };
    const people = [
      ...(ownerUser?.user?.email ? [{ email: ownerUser.user.email.toLowerCase(), name: null, role: 'Dono da conta', papel: 'dono' }] : []),
      ...(team ?? []).filter((t) => t.email).map((t) => ({ email: String(t.email).toLowerCase(), name: t.name, role: ROLE[t.role] ?? t.role, papel: t.role })),
    ];
    return json({ access: true, members: people });
  }

  // Aviso de agenda (OxyCalendar): convite, lembrete ou cancelamento para um convidado.
  if (body.action === 'avisar') {
    const b = body as Record<string, unknown>;
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const canal = b.canal === 'whatsapp' ? 'whatsapp' : b.canal === 'email' ? 'email' : '';
    const texto = str(b.texto, 4000);
    if (!canal || !texto) return json({ access: true, ok: false, error: 'Aviso incompleto.' }, 400);
    try {
      if (canal === 'email') {
        if (!hasResend()) return json({ access: true, ok: false, estado: 'aguardando_integracao', error: 'E-mail do OxySDR não configurado (RESEND_API_KEY).' });
        const to = str(b.para, 200).toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ access: true, ok: false, error: 'E-mail do convidado inválido.' }, 400);
        // Remetente: o próprio e-mail de quem criou, se for do domínio verificado; senão o remetente da conta.
        let from = /@oxycom\.tech$/i.test(email) ? email : '';
        if (!from) {
          const { data: p } = await admin.from('profiles').select('sender_email').eq('id', owner).maybeSingle();
          from = p?.sender_email || Deno.env.get('EMAIL_FROM_FALLBACK') || '';
        }
        if (!from) return json({ access: true, ok: false, error: 'Sem remetente de e-mail configurado no OxySDR.' });
        const ics = str(b.ics, 20000);
        const r = await sendEmail({
          from,
          fromName: str(b.remetente, 80) || 'Oxycom',
          to,
          subject: str(b.assunto, 200) || 'Agenda Oxycom',
          text: texto,
          html: str(b.html, 20000) || undefined,
          replyTo: email,
          transactional: true,
          attachments: ics ? [{ filename: 'convite.ics', content: b64(ics), contentType: `text/calendar; charset=utf-8; method=${b.metodo === 'CANCEL' ? 'CANCEL' : 'REQUEST'}` }] : undefined,
        });
        return json({ access: true, ok: true, id: r.externalId });
      }
      if (!hasWhatsapp()) return json({ access: true, ok: false, estado: 'aguardando_integracao', error: 'WhatsApp oficial não configurado no OxySDR.' });
      const template = (Deno.env.get('WHATSAPP_AGENDA_TEMPLATE') ?? '').trim();
      if (!template) return json({ access: true, ok: false, estado: 'aguardando_template', error: 'Falta o modelo de mensagem de agenda aprovado pela Meta (WHATSAPP_AGENDA_TEMPLATE).' });
      const phone = str(b.para, 30).replace(/\D/g, '');
      if (phone.length < 10) return json({ access: true, ok: false, error: 'Telefone do convidado inválido.' }, 400);
      const r = await sendWhatsapp({ to: phone, text: texto, templateName: template });
      return json({ access: true, ok: true, id: r.externalId });
    } catch (e) {
      return json({ access: true, ok: false, error: e instanceof Error ? e.message.slice(0, 300) : 'Falha no envio.' });
    }
  }

  if (body.action === 'pendencias') {
    const [tarefas, respostas, quentes] = await Promise.all([
      admin.from('tasks').select('id', { count: 'exact', head: true }).eq('owner_id', owner).eq('status', 'aberta').lte('due_at', endOfTodayBrasilia()),
      admin.from('leads').select('id', { count: 'exact', head: true }).eq('owner_id', owner).eq('stage', 'respondeu'),
      admin
        .from('leads')
        .select('id', { count: 'exact', head: true })
        .eq('owner_id', owner)
        .eq('score_tier', 'alta')
        .in('stage', ['novo', 'qualificado', 'contato_preparado']),
    ]);
    return json({
      access: true,
      items: [
        { key: 'tarefas', label: 'tarefas para hoje ou atrasadas', count: tarefas.count ?? 0, para: '/tarefas', tone: 'changes' },
        { key: 'respostas', label: 'leads responderam e aguardam retorno', count: respostas.count ?? 0, para: '/pipeline', tone: 'primary' },
        { key: 'quentes', label: 'leads quentes ainda sem contato', count: quentes.count ?? 0, para: '/leads', tone: 'awaiting' },
      ],
    });
  }

  return json({ error: 'Ação desconhecida' }, 400);
});

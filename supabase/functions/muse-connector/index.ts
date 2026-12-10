// Edge Function `muse-connector` — conector MCP para o Muse (agente pessoal da Meta) trabalhar com o OxySDR.
//
//  POST /muse-connector          MCP (JSON-RPC por HTTP). Autenticação: Authorization: Bearer oxs_…
//  POST /muse-connector/manage   Gerar, listar e revogar chaves (login do OxySDR; só o administrador).
//
// A chave é gerada no OxySDR, guardada só como hash e pode ser revogada a qualquer momento.
// Permissões do conector: cadastrar prospects (sem duplicar) e ler resultados. Não apaga, não envia mensagens,
// não devolve telefones nem conversas. Deploy com --no-verify-jwt: cada rota confere a própria credencial.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { handleInbound } from '../_shared/automation/engine.ts';
import { applyCorrection, BEELIE_STAGES, correctionLabel, readIntel, type BeelieStage, type Temperature } from '../_shared/automation/beelie.ts';
import { openToken } from '../_shared/instagram/crypto.ts';
import { metaConfig } from '../_shared/instagram/graph.ts';
import { sendText, setHuman, toLead, windowOpen } from '../_shared/instagram/inbox.ts';
import {
  cleanProspects, igHandle, INSTRUCTIONS, liUrl, siteDomain, looksLikeKey, MUSE_ORIGIN, MUSE_TAG, museDedupeKey, newKey, phoneKey, PROTOCOLS,
  rpcError, rpcResult, sameCompany, SERVER_INFO, sha256Hex, toolText, TOOLS, type Prospect, type Row,
} from '../_shared/muse/connector.ts';

// deno-lint-ignore no-explicit-any
type Db = any;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, mcp-protocol-version, mcp-session-id',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });

const service = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (path.endsWith('/manage')) return manage(req);
  // Sem fluxo SSE: o servidor é sem estado e responde só por POST.
  if (req.method === 'GET') return json({ error: 'Use POST (MCP por HTTP, sem SSE).' }, 405, { Allow: 'POST' });
  if (req.method === 'DELETE') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);
  return mcp(req);
});

// ---------------- MCP ----------------

interface Ctx { db: Db; ownerId: string; keyId: string }

async function authKey(req: Request): Promise<Ctx | null> {
  const h = req.headers.get('Authorization') ?? '';
  const key = h.replace(/^Bearer\s+/i, '').trim();
  if (!looksLikeKey(key)) return null;
  const db = service();
  const { data } = await db.from('connector_keys').select('id, owner_id, revoked_at').eq('key_hash', await sha256Hex(key)).maybeSingle();
  if (!data || data.revoked_at) return null;
  await db.from('connector_keys').update({ last_used_at: new Date().toISOString() }).eq('id', data.id);
  return { db, ownerId: data.owner_id, keyId: data.id };
}

async function mcp(req: Request): Promise<Response> {
  const ctx = await authKey(req);
  if (!ctx) {
    return json(rpcError(null, -32001, 'Chave do OxySDR inválida ou revogada. Gere uma nova em OxySDR → Configurações → Muse.'), 401, {
      'WWW-Authenticate': 'Bearer realm="oxysdr"',
    });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(rpcError(null, -32700, 'JSON inválido'), 400);
  }
  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as Row[];
  const out: unknown[] = [];
  for (const m of msgs.slice(0, 20)) {
    const r = await handle(ctx, m);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202, headers: cors }); // só notificações
  return json(batch ? out : out[0]);
}

async function handle(ctx: Ctx, m: Row): Promise<unknown | null> {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcError(m?.id, -32600, 'Pedido inválido');
  const isNotification = m.id === undefined || m.id === null;
  if (isNotification) return null;
  const params = (m.params ?? {}) as Row;
  switch (m.method) {
    case 'initialize': {
      const asked = String(params.protocolVersion ?? '');
      return rpcResult(m.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(m.id, {});
    case 'tools/list':
      return rpcResult(m.id, { tools: TOOLS });
    case 'resources/list':
      return rpcResult(m.id, { resources: [] });
    case 'prompts/list':
      return rpcResult(m.id, { prompts: [] });
    case 'tools/call': {
      const name = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Row;
      try {
        const res = await callTool(ctx, name, args);
        if (!res) return rpcError(m.id, -32602, `Ferramenta desconhecida: ${name}`);
        await event(ctx, name, true, res.summary);
        return rpcResult(m.id, toolText(res.data, res.text));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await event(ctx, name, false, msg);
        return rpcResult(m.id, toolText({ erro: msg }, `Não deu certo: ${msg}`, true));
      }
    }
    default:
      return rpcError(m.id, -32601, `Método não suportado: ${m.method}`);
  }
}

async function event(ctx: Ctx, tool: string, ok: boolean, summary: string) {
  await ctx.db.from('connector_events').insert({ owner_id: ctx.ownerId, key_id: ctx.keyId, tool, ok, summary: summary.slice(0, 500) });
}

interface ToolOut { data: Row; text: string; summary: string }

async function callTool(ctx: Ctx, name: string, args: Row): Promise<ToolOut | null> {
  if (name === 'cadastrar_prospects') return cadastrar(ctx, args);
  if (name === 'consultar_leads') return consultar(ctx, args);
  if (name === 'fila_engajamento_hoje') return fila(ctx);
  if (name === 'resultados_semana') return resultados(ctx);
  if (name === 'contas_sociais') return contas(ctx);
  if (name === 'registrar_engajamento') return registrarEngajamento(ctx, args);
  if (name === 'registrar_resposta') return registrarResposta(ctx, args);
  if (name === 'registrar_evento_social') return registrarEvento(ctx, args);
  if (name === 'instagram_conversas') return igConversas(ctx, args);
  if (name === 'atualizar_lead') return atualizarLead(ctx, args);
  if (name === 'consultar_tarefas') return consultarTarefas(ctx, args);
  if (name === 'reportar_erro_beelie') return reportarErroBeelie(ctx, args);
  if (name === 'concluir_tarefa') return concluirTarefa(ctx, args);
  if (name === 'definir_proximo_passo') return definirProximoPasso(ctx, args);
  if (name === 'instagram_responder') return igResponder(ctx, args);
  if (name === 'instagram_classificar') return igClassificar(ctx, args);
  return null;
}

// ---------- cadastrar_prospects ----------

const like = (s: string) => s.replace(/[%,()"\\*]/g, ' ').replace(/\s+/g, ' ').trim();
/** Valor entre aspas no filtro `or` do PostgREST (pontos e espaços não quebram o filtro). */
const q_ = (s: string) => `"${s}"`;

async function findCompany(db: Db, ownerId: string, p: Prospect): Promise<{ company: Row; by: string } | null> {
  const ors: string[] = [];
  if (p.instagram) ors.push(`instagram.ilike.${q_(`%${like(p.instagram)}%`)}`);
  if (p.site) ors.push(`website.ilike.${q_(`%${like(p.site)}%`)}`);
  const ph = phoneKey(p.telefone);
  if (ph) ors.push(`phone.ilike.%${ph.slice(-4)}%`, `whatsapp.ilike.%${ph.slice(-4)}%`);
  const n = like(p.nome);
  if (n.length >= 3) ors.push(`legal_name.ilike.${q_(n)}`, `trade_name.ilike.${q_(n)}`);
  if (!ors.length) return null;
  const { data } = await db
    .from('companies')
    .select('id, legal_name, trade_name, city, state, segment, instagram, linkedin, website, phone, whatsapp, field_provenance')
    .eq('owner_id', ownerId)
    .or(ors.join(','))
    .limit(80);
  for (const c of data ?? []) {
    const by = sameCompany(p, c);
    if (by) return { company: c, by };
  }
  // Nome com acentos/caixa diferente: segunda tentativa pela primeira palavra longa.
  const word = p.nome.split(/\s+/).find((w) => w.length >= 4);
  if (word) {
    const { data: more } = await db
      .from('companies')
      .select('id, legal_name, trade_name, city, state, segment, instagram, linkedin, website, phone, whatsapp, field_provenance')
      .eq('owner_id', ownerId)
      .or(`legal_name.ilike.${q_(`%${like(word)}%`)},trade_name.ilike.${q_(`%${like(word)}%`)}`)
      .limit(80);
    for (const c of more ?? []) {
      const by = sameCompany(p, c);
      if (by) return { company: c, by };
    }
  }
  return null;
}

async function activity(db: Db, ownerId: string, leadId: string, type: string, description: string, payload: Row = {}) {
  await db.from('lead_activities').insert({ owner_id: ownerId, lead_id: leadId, type, description, payload: { via: 'muse', ...payload }, actor_id: null });
}

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === '' || /^a identificar$/i.test(String(v).trim());

/** Completa só campos vazios da empresa/lead já existente. Nunca sobrescreve o que já está preenchido. */
async function fillEmpty(db: Db, ownerId: string, c: Row, lead: Row, p: Prospect): Promise<string[]> {
  const patch: Row = {};
  const prov: Row = { ...(c.field_provenance ?? {}) };
  const done: string[] = [];
  const put = (col: string, val: string | undefined, label: string, provKey: string) => {
    if (!val || !blank(c[col])) return;
    patch[col] = val;
    prov[provKey] = 'muse';
    done.push(label);
  };
  put('segment', p.segmento, 'segmento', 'segment');
  put('city', p.cidade, 'cidade', 'city');
  put('state', p.uf, 'UF', 'state');
  put('website', p.site && `https://${p.site}`, 'site', 'website');
  put('instagram', p.instagram && `@${p.instagram}`, 'Instagram', 'instagram');
  put('linkedin', p.linkedin, 'LinkedIn', 'linkedin');
  if (p.telefone && blank(c.phone) && blank(c.whatsapp)) put('phone', p.telefone, 'telefone', 'phone');
  if (Object.keys(patch).length) {
    patch.field_provenance = prov;
    const { error } = await db.from('companies').update(patch).eq('owner_id', ownerId).eq('id', c.id);
    if (error) return [];
  }
  if (p.contato && blank(lead.contact_name)) {
    const { error } = await db.from('leads').update({ contact_name: p.contato }).eq('owner_id', ownerId).eq('id', lead.id);
    if (!error) done.push('contato');
  }
  return done;
}

async function cadastrar(ctx: Ctx, args: Row): Promise<ToolOut> {
  const { db, ownerId } = ctx;
  const { ok, rejected } = cleanProspects(args.prospects);
  const results: Row[] = [];
  for (const p of ok) {
    const hit = await findCompany(db, ownerId, p);
    if (hit) {
      const { data: lead } = await db.from('leads').select('id, stage, tags, contact_name').eq('owner_id', ownerId).eq('company_id', hit.company.id).maybeSingle();
      if (lead) {
        const filled = await fillEmpty(db, ownerId, hit.company, lead, p);
        const what = filled.length ? ` Completou: ${filled.join(', ')}.` : '';
        await activity(db, ownerId, lead.id, 'note_added', `Muse indicou esta empresa de novo${p.motivo ? `: ${p.motivo}` : '.'}${what}`, { motivo: p.motivo ?? null, completou: filled });
        results.push({ nome: p.nome, status: 'ja_existia', lead_id: lead.id, etapa: lead.stage, por: hit.by, completou: filled });
        continue;
      }
    }
    let companyId = hit?.company.id as string | undefined;
    if (!companyId) {
      const { data: comp, error } = await db
        .from('companies')
        .insert({
          owner_id: ownerId,
          legal_name: p.nome,
          segment: p.segmento || 'A identificar',
          city: p.cidade || 'A identificar',
          state: p.uf || '',
          ...(p.site ? { website: `https://${p.site}` } : {}),
          ...(p.linkedin ? { linkedin: p.linkedin } : {}),
          ...(p.instagram ? { instagram: `@${p.instagram}` } : {}),
          ...(p.telefone ? { phone: p.telefone } : {}),
          field_provenance: Object.fromEntries(
            ['legalName', p.site && 'website', p.instagram && 'instagram', p.telefone && 'phone'].filter(Boolean).map((k) => [k, 'muse']),
          ),
          dedupe_key: museDedupeKey(p),
          created_by: null,
        })
        .select('id')
        .single();
      if (error || !comp) {
        // Corrida com outra chamada: a mesma chave de duplicidade já entrou.
        const { data: same } = await db.from('companies').select('id').eq('owner_id', ownerId).eq('dedupe_key', museDedupeKey(p)).maybeSingle();
        if (!same) {
          results.push({ nome: p.nome, status: 'erro', motivo: error?.message ?? 'falha ao gravar a empresa' });
          continue;
        }
        companyId = same.id;
        const { data: lead } = await db.from('leads').select('id, stage').eq('owner_id', ownerId).eq('company_id', same.id).maybeSingle();
        if (lead) {
          results.push({ nome: p.nome, status: 'ja_existia', lead_id: lead.id, etapa: lead.stage, por: 'cadastro' });
          continue;
        }
      } else companyId = comp.id;
    }
    const { data: lead, error: e2 } = await db
      .from('leads')
      .insert({
        owner_id: ownerId,
        company_id: companyId,
        origin: MUSE_ORIGIN,
        stage: 'novo',
        ...(p.contato ? { contact_name: p.contato } : {}),
        tags: [MUSE_TAG],
        created_by: null,
      })
      .select('id')
      .single();
    if (e2 || !lead) {
      results.push({ nome: p.nome, status: 'erro', motivo: e2?.message ?? 'falha ao gravar o lead' });
      continue;
    }
    await activity(db, ownerId, lead.id, 'discovered', `Cadastrado pelo Muse${p.motivo ? `: ${p.motivo}` : '.'}`, { motivo: p.motivo ?? null });
    results.push({ nome: p.nome, status: 'novo', lead_id: lead.id, etapa: 'novo' });
  }
  for (const r of rejected) results.push({ indice: r.index, status: 'recusado', motivo: r.reason });

  const n = (s: string) => results.filter((r) => r.status === s).length;
  const completados = results.filter((r) => r.completou?.length).length;
  const counts = { novos: n('novo'), ja_existiam: n('ja_existia'), completados, recusados: n('recusado'), erros: n('erro') };
  const text =
    `${counts.novos} novo(s) no OxySDR, ${counts.ja_existiam} já existia(m)` +
    (completados ? ` (${completados} com dados completados)` : '') +
    (counts.recusados ? `, ${counts.recusados} recusado(s)` : '') +
    (counts.erros ? `, ${counts.erros} com erro` : '') +
    '.\n' +
    results.map((r) => `- ${r.nome ?? `#${r.indice}`}: ${r.status}${r.etapa ? ` (etapa ${r.etapa})` : ''}${r.completou?.length ? ` — completou ${r.completou.join(', ')}` : ''}${r.motivo ? ` — ${r.motivo}` : ''}`).join('\n');
  return { data: { ...counts, resultados: results }, text, summary: `${counts.novos} novos, ${counts.ja_existiam} existentes (${completados} completados), ${counts.recusados + counts.erros} não entraram` };
}

// ---------- consultar_leads ----------

async function consultar(ctx: Ctx, args: Row): Promise<ToolOut> {
  const limite = Math.min(50, Math.max(1, Number(args.limite) || 20));
  let q = ctx.db
    .from('leads')
    .select('id, stage, current_score, score_tier, origin, tags, last_activity_at, created_at, contact_name, next_action, next_action_at, companies!inner(legal_name, trade_name, city, state, segment, instagram, linkedin, website)')
    .eq('owner_id', ctx.ownerId)
    .order('last_activity_at', { ascending: false })
    .limit(limite);
  if ((args.origem ?? (typeof args.busca === 'string' && args.busca.trim() ? 'todas' : 'muse')) !== 'todas') q = q.eq('origin', MUSE_ORIGIN);
  if (typeof args.etapa === 'string' && args.etapa) q = q.eq('stage', args.etapa);
  const busca = typeof args.busca === 'string' ? like(args.busca).slice(0, 60) : '';
  if (busca) {
    // Busca também pelo nome do contato (o lead pode ser conhecido pelo nome da pessoa).
    const { data: byContact } = await ctx.db.from('leads').select('id').eq('owner_id', ctx.ownerId).ilike('contact_name', `%${busca}%`).limit(50);
    const { data: byCompany } = await ctx.db
      .from('companies')
      .select('id')
      .eq('owner_id', ctx.ownerId)
      .or(`legal_name.ilike.${q_(`%${busca}%`)},trade_name.ilike.${q_(`%${busca}%`)},instagram.ilike.${q_(`%${busca}%`)}`)
      .limit(200);
    const leadIds = (byContact ?? []).map((r: Row) => r.id);
    const compIds = (byCompany ?? []).map((r: Row) => r.id);
    if (!leadIds.length && !compIds.length) return { data: { total: 0, leads: [] }, text: 'Nenhum lead encontrado com esses filtros.', summary: '0 leads' };
    const parts = [leadIds.length ? `id.in.(${leadIds.join(',')})` : '', compIds.length ? `company_id.in.(${compIds.join(',')})` : ''].filter(Boolean);
    q = q.or(parts.join(','));
  }
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const leads = (data ?? []).map((l: Row) => ({
    lead_id: l.id,
    empresa: l.companies?.trade_name || l.companies?.legal_name,
    cidade: [l.companies?.city, l.companies?.state].filter(Boolean).join('/'),
    segmento: l.companies?.segment,
    instagram: l.companies?.instagram ?? null,
    linkedin: l.companies?.linkedin ?? null,
    site: l.companies?.website ?? null,
    etapa: l.stage,
    origem: l.origin,
    ultima_atividade: l.last_activity_at,
    contato: l.contact_name ?? null,
    proximo_passo: l.next_action ?? null,
    data_proximo_passo: l.next_action_at ? String(l.next_action_at).slice(0, 10) : null,
  }));
  const text = leads.length
    ? leads.map((l: Row) => `- ${l.empresa} (${l.cidade || 'cidade?'}): etapa ${l.etapa}${l.proximo_passo ? ` · próximo passo: ${l.proximo_passo} (${l.data_proximo_passo})` : ''}`).join('\n')
    : 'Nenhum lead encontrado com esses filtros.';
  return { data: { total: leads.length, leads }, text, summary: `${leads.length} leads` };
}

// ---------- fila_engajamento_hoje ----------

const todaySP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

async function fila(ctx: Ctx): Promise<ToolOut> {
  const { data, error } = await ctx.db
    .from('engagement_queue')
    .select('id, channel, kind, lead_id, title, profile_url, target_url, context, suggestion, status')
    .eq('owner_id', ctx.ownerId)
    .eq('for_date', todaySP())
    .order('created_at', { ascending: true })
    .limit(80);
  if (error) throw new Error(error.message);
  const items = (data ?? []).map((r: Row) => ({
    id: r.id,
    lead_id: r.lead_id,
    contexto: r.context,
    canal: r.channel,
    tipo: r.kind,
    quem: r.title,
    perfil: r.profile_url,
    post: r.target_url,
    sugestao_ia: r.suggestion,
    status: r.status,
  }));
  const pend = items.filter((i: Row) => i.status === 'sugerida').length;
  const text = items.length
    ? `${pend} pendente(s), ${items.length - pend} resolvida(s) hoje. Os textos são sugestões de IA; a equipe envia manualmente.\n` +
      items.filter((i: Row) => i.status === 'sugerida').map((i: Row) => `- ${i.canal} · ${i.tipo} · ${i.quem}`).join('\n')
    : 'Nenhum item de engajamento sugerido para hoje.';
  // Próximos passos de leads que vencem hoje ou estão atrasados (planejados com definir_proximo_passo).
  const fimDoDia = new Date(`${todaySP()}T23:59:59-03:00`).toISOString();
  const { data: passos } = await ctx.db
    .from('leads')
    .select('id, next_action, next_action_at, stage, contact_name, companies(legal_name, trade_name, instagram, linkedin)')
    .eq('owner_id', ctx.ownerId)
    .not('next_action', 'is', null)
    .lte('next_action_at', fimDoDia)
    .gte('next_action_at', new Date(Date.now() - 14 * 86400_000).toISOString()) // atrasados há até 14 dias; mais antigos ficam em consultar_leads
    .not('stage', 'in', '(cliente,nao_interessado,descartado)')
    .order('next_action_at', { ascending: true })
    .limit(50);
  const proximos = (passos ?? []).map((l: Row) => ({
    lead_id: l.id,
    empresa: l.companies?.trade_name || l.companies?.legal_name,
    contato: l.contact_name ?? null,
    instagram: l.companies?.instagram ?? null,
    linkedin: l.companies?.linkedin ?? null,
    etapa: l.stage,
    proximo_passo: l.next_action,
    data_proximo_passo: String(l.next_action_at).slice(0, 10),
    atrasado: String(l.next_action_at).slice(0, 10) < todaySP(),
  }));
  const textoPassos = proximos.length
    ? `\nPróximos passos para hoje (${proximos.length}):\n` + proximos.map((p: Row) => `- ${p.empresa}: ${p.proximo_passo} (${p.data_proximo_passo}${p.atrasado ? ', atrasado' : ''})`).join('\n')
    : '';
  return {
    data: { data: todaySP(), pendentes: pend, itens: items, proximos_passos: proximos },
    text: text + textoPassos,
    summary: `${items.length} itens, ${pend} pendentes, ${proximos.length} próximos passos`,
  };
}

// ---------- resultados_semana ----------

async function resultados(ctx: Ctx): Promise<ToolOut> {
  const { db, ownerId } = ctx;
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const count = async (q: Db) => {
    const { count: c, error } = await q;
    if (error) throw new Error(error.message);
    return c ?? 0;
  };
  const [museNovos, museTotal, respostas, reunioes, engFeito] = await Promise.all([
    count(db.from('leads').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).eq('origin', MUSE_ORIGIN).gte('created_at', since)),
    count(db.from('leads').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).eq('origin', MUSE_ORIGIN)),
    count(db.from('leads').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).in('stage', ['respondeu', 'interessado']).gte('updated_at', since)),
    count(db.from('leads').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).eq('stage', 'reuniao').gte('updated_at', since)),
    count(db.from('engagement_queue').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).eq('status', 'feita').gte('done_at', since)),
  ]);
  const { data: stages, error } = await db.from('leads').select('stage').eq('owner_id', ownerId).eq('origin', MUSE_ORIGIN).limit(5000);
  if (error) throw new Error(error.message);
  const porEtapa: Record<string, number> = {};
  for (const s of stages ?? []) porEtapa[s.stage] = (porEtapa[s.stage] ?? 0) + 1;
  const social: Record<string, number> = {};
  const { data: feitos } = await db.from('engagement_queue').select('channel, kind, done_via').eq('owner_id', ownerId).eq('status', 'feita').gte('done_at', since).limit(5000);
  for (const f of feitos ?? []) social[`${f.channel}_${f.kind}`] = (social[`${f.channel}_${f.kind}`] ?? 0) + 1;
  const respSocial = await count(db.from('inbound_messages').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).in('channel', ['instagram', 'linkedin']).gte('received_at', since));
  const data = {
    periodo: 'últimos 7 dias',
    engajamento_social_feito: social,
    respostas_instagram_linkedin: respSocial,
    prospects_do_muse_na_semana: museNovos,
    prospects_do_muse_no_total: museTotal,
    leads_do_muse_por_etapa: porEtapa,
    leads_que_responderam_na_semana: respostas,
    leads_em_reuniao_atualizados_na_semana: reunioes,
    engajamentos_feitos_na_semana: engFeito,
  };
  const text =
    `Últimos 7 dias: ${museNovos} prospect(s) do Muse cadastrados (${museTotal} no total). ` +
    `${respostas} lead(s) responderam, ${reunioes} em reunião, ${engFeito} engajamento(s) feitos.\n` +
    `Respostas no Instagram/LinkedIn: ${respSocial}. Engajamento por canal: ${Object.entries(social).map(([k, v]) => `${k.replace('_', ' ')} ${v}`).join(', ') || 'nenhum'}.\n` +
    `Leads do Muse por etapa: ${Object.entries(porEtapa).map(([k, v]) => `${k} ${v}`).join(', ') || 'nenhum ainda'}.`;
  return { data, text, summary: `${museNovos} novos na semana` };
}

// ---------------- gestão das chaves (OxySDR) ----------------

async function manage(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);
  const user = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: me } = await user.auth.getUser();
  if (!me.user) return json({ error: 'Faça login de novo.' }, 401);
  const [{ data: owner }, { data: admin }] = await Promise.all([user.rpc('current_owner'), user.rpc('is_admin')]);
  if (!owner || admin !== true) return json({ error: 'Só o administrador da conta gerencia o conector do Muse.' }, 403);
  let b: Row = {};
  try {
    b = await req.json();
  } catch {
    /* corpo vazio = listar */
  }
  const db = service();
  const action = String(b.action ?? 'list');

  if (action === 'create') {
    const key = newKey();
    const name = String(b.name ?? 'Muse').trim().slice(0, 60) || 'Muse';
    const { data, error } = await db
      .from('connector_keys')
      .insert({ owner_id: owner, name, key_hash: await sha256Hex(key), prefix: key.slice(0, 10), created_by: me.user.id })
      .select('id, name, prefix, created_at')
      .single();
    if (error) return json({ error: /relation .* does not exist/i.test(error.message) ? 'Falta aplicar a migração do conector no banco.' : error.message }, 500);
    return json({ ok: true, key, item: data });
  }
  if (action === 'revoke') {
    const id = String(b.id ?? '');
    const { error } = await db.from('connector_keys').update({ revoked_at: new Date().toISOString() }).eq('owner_id', owner).eq('id', id).is('revoked_at', null);
    return error ? json({ error: error.message }, 500) : json({ ok: true });
  }
  const [{ data: keys, error }, { data: events }] = await Promise.all([
    db.from('connector_keys').select('id, name, prefix, created_at, last_used_at, revoked_at').eq('owner_id', owner).order('created_at', { ascending: false }).limit(20),
    db.from('connector_events').select('tool, ok, summary, created_at').eq('owner_id', owner).order('created_at', { ascending: false }).limit(15),
  ]);
  if (error) return json({ error: /relation .* does not exist/i.test(error.message) ? 'Falta aplicar a migração do conector no banco.' : error.message }, 500);
  return json({ keys: keys ?? [], events: events ?? [] });
}


// ---------- Instagram e LinkedIn ----------

async function usoHoje(db: Db, ownerId: string): Promise<Record<string, Record<string, number>>> {
  const { data } = await db.from('engagement_queue').select('account_id, kind').eq('owner_id', ownerId).eq('status', 'feita').eq('for_date', todaySP());
  const out: Record<string, Record<string, number>> = {};
  for (const r of data ?? []) {
    const k = r.account_id ?? 'sem_conta';
    out[k] ??= { comentario: 0, convite: 0, mensagem: 0 };
    out[k][r.kind] = (out[k][r.kind] ?? 0) + 1;
  }
  return out;
}

async function contas(ctx: Ctx): Promise<ToolOut> {
  const { data, error } = await ctx.db
    .from('social_accounts')
    .select('id, channel, label, profile_url, responsible, daily_comments, daily_invites, daily_messages, notes')
    .eq('owner_id', ctx.ownerId)
    .eq('active', true)
    .order('channel');
  if (error) throw new Error(/does not exist/i.test(error.message) ? 'Contas sociais ainda não configuradas no OxySDR.' : error.message);
  const uso = await usoHoje(ctx.db, ctx.ownerId);
  const contasOut = (data ?? []).map((a: Row) => {
    const u = uso[a.id] ?? { comentario: 0, convite: 0, mensagem: 0 };
    return {
      conta_id: a.id,
      canal: a.channel,
      nome: a.label,
      perfil: a.profile_url,
      responsavel: a.responsible,
      observacoes: a.notes,
      restam_hoje: {
        comentarios: Math.max(0, a.daily_comments - u.comentario),
        convites: Math.max(0, a.daily_invites - u.convite),
        mensagens: Math.max(0, a.daily_messages - u.mensagem),
      },
    };
  });
  const text = contasOut.length
    ? contasOut.map((c: Row) => `- ${c.nome} (${c.canal}): restam hoje ${c.restam_hoje.comentarios} comentários, ${c.restam_hoje.convites} convites, ${c.restam_hoje.mensagens} mensagens`).join('\n')
    : 'Nenhuma conta social cadastrada. Peça para cadastrar em OxySDR → Configurações → Contas sociais (Muse).';
  return { data: { contas: contasOut }, text, summary: `${contasOut.length} contas` };
}

async function registrarEngajamento(ctx: Ctx, args: Row): Promise<ToolOut> {
  const itens = (Array.isArray(args.itens) ? args.itens : []).slice(0, 80) as Row[];
  const { data: accs } = await ctx.db.from('social_accounts').select('id').eq('owner_id', ctx.ownerId);
  const valid = new Set((accs ?? []).map((a: Row) => a.id));
  const res: Row[] = [];
  for (const it of itens) {
    const id = String(it.id ?? '');
    const status = it.status === 'feita' ? 'feita' : it.status === 'descartada' ? 'descartada' : '';
    if (!id && status) {
      res.push(await novoEngajamento(ctx, it, status, valid));
      continue;
    }
    if (!/^[0-9a-f-]{36}$/i.test(id) || !status) {
      res.push({ id, ok: false, motivo: 'id ou status inválido' });
      continue;
    }
    const patch: Row = { status, done_at: new Date().toISOString(), done_via: 'muse' };
    if (status === 'feita' && typeof it.texto_usado === 'string' && it.texto_usado.trim()) patch.final_text = it.texto_usado.trim().slice(0, 3000);
    if (status === 'descartada' && typeof it.motivo === 'string' && it.motivo.trim()) patch.final_text = it.motivo.trim().slice(0, 500);
    if (typeof it.conta_id === 'string' && valid.has(it.conta_id)) patch.account_id = it.conta_id;
    const { data: row, error } = await ctx.db
      .from('engagement_queue')
      .update(patch)
      .eq('owner_id', ctx.ownerId)
      .eq('id', id)
      .eq('status', 'sugerida')
      .select('id, lead_id, channel, kind, title')
      .maybeSingle();
    if (error || !row) {
      res.push({ id, ok: false, motivo: error?.message ?? 'item não encontrado ou já resolvido' });
      continue;
    }
    if (row.lead_id) {
      const what = { comentario: 'Comentário', convite: 'Convite de conexão', mensagem: 'Mensagem' }[row.kind as string] ?? 'Ação';
      const canal = row.channel === 'linkedin' ? 'LinkedIn' : 'Instagram';
      if (status === 'feita') {
        await activity(ctx.db, ctx.ownerId, row.lead_id, 'message_sent', `${what} no ${canal} feito pelo Muse`, { canal: row.channel, tipo: row.kind, texto: patch.final_text ?? null });
        await ctx.db.from('leads').update({ last_contact_at: new Date().toISOString() }).eq('owner_id', ctx.ownerId).eq('id', row.lead_id).in('stage', ['novo', 'qualificado', 'contato_preparado', 'contatado', 'em_cadencia', 'sem_resposta']);
      } else if (it.motivo) {
        await activity(ctx.db, ctx.ownerId, row.lead_id, 'note_added', `Muse descartou ${what.toLowerCase()} no ${canal}: ${String(it.motivo).slice(0, 300)}`);
      }
    }
    res.push({ id, ok: true, status });
  }
  const ok = res.filter((r) => r.ok).length;
  return {
    data: { registrados: ok, falharam: res.length - ok, resultados: res },
    text: `${ok} registrado(s)` + (res.length - ok ? `, ${res.length - ok} não: ${res.filter((r) => !r.ok).map((r) => `${r.id || '?'} (${r.motivo})`).join('; ')}` : '.'),
    summary: `${ok} engajamentos registrados`,
  };
}

/** Acha o lead pelo id, @instagram, LinkedIn ou nome. Nunca cria lead aqui. */
async function findLead(ctx: Ctx, args: Row): Promise<Row | null> {
  const { db, ownerId } = ctx;
  if (typeof args.lead_id === 'string' && /^[0-9a-f-]{36}$/i.test(args.lead_id)) {
    const { data } = await db.from('leads').select('id, company_id, stage').eq('owner_id', ownerId).eq('id', args.lead_id).maybeSingle();
    if (data) return data;
  }
  const p: Prospect = {
    nome: typeof args.empresa === 'string' ? args.empresa.trim().slice(0, 160) : '',
    instagram: igHandle(typeof args.instagram === 'string' ? args.instagram : '') || undefined,
  };
  const li = liUrl(typeof args.linkedin === 'string' ? args.linkedin : '');
  if (li) {
    const slug = li.split('/').pop()!;
    const { data } = await db.from('companies').select('id').eq('owner_id', ownerId).ilike('linkedin', `%${like(slug)}%`).limit(1);
    if (data?.[0]) {
      const { data: l } = await db.from('leads').select('id, company_id, stage').eq('owner_id', ownerId).eq('company_id', data[0].id).maybeSingle();
      if (l) return l;
    }
  }
  if (!p.nome && !p.instagram) return null;
  if (!p.nome) p.nome = p.instagram!;
  const hit = await findCompany(db, ownerId, p);
  if (!hit) return null;
  const { data: l } = await db.from('leads').select('id, company_id, stage').eq('owner_id', ownerId).eq('company_id', hit.company.id).maybeSingle();
  return l ?? null;
}

async function registrarResposta(ctx: Ctx, args: Row): Promise<ToolOut> {
  const canal = args.canal === 'linkedin' ? 'linkedin' : args.canal === 'instagram' ? 'instagram' : '';
  const texto = typeof args.texto === 'string' ? args.texto.trim().slice(0, 4000) : '';
  if (!canal || !texto) throw new Error('Informe o canal (instagram ou linkedin) e o texto recebido.');
  const lead = await findLead(ctx, args);
  if (!lead) throw new Error('Lead não encontrado no OxySDR. Cadastre a empresa com cadastrar_prospects e envie de novo.');
  const ext = typeof args.id_externo === 'string' && args.id_externo.trim() ? `muse:${args.id_externo.trim().slice(0, 200)}` : undefined;
  let quando: string | undefined;
  if (typeof args.recebida_em === 'string' && !Number.isNaN(Date.parse(args.recebida_em))) quando = new Date(args.recebida_em).toISOString();
  const r = await handleInbound(ctx.db, {
    ownerId: ctx.ownerId,
    leadId: lead.id,
    channel: canal,
    from: typeof args.autor === 'string' ? args.autor.slice(0, 120) : canal,
    body: texto,
    externalId: ext,
    receivedAt: quando,
  });
  const { data: after } = await ctx.db.from('leads').select('stage, next_action').eq('id', lead.id).maybeSingle();
  return {
    data: { lead_id: lead.id, etapa: after?.stage ?? lead.stage, proxima_acao: after?.next_action ?? null, registrada: !!r },
    text: `Resposta registrada no OxySDR. Etapa: ${after?.stage ?? lead.stage}.` + (after?.next_action ? ` Próxima ação: ${after.next_action}` : ''),
    summary: `resposta ${canal} registrada`,
  };
}

async function registrarEvento(ctx: Ctx, args: Row): Promise<ToolOut> {
  const canal = args.canal === 'linkedin' ? 'LinkedIn' : args.canal === 'instagram' ? 'Instagram' : '';
  const label: Record<string, string> = {
    conexao_aceita: 'aceitou o convite de conexão',
    seguiu_de_volta: 'seguiu de volta',
    interagiu_post: 'interagiu com um post nosso',
    visitou_perfil: 'visitou o perfil',
  };
  const tipo = String(args.tipo ?? '');
  if (!canal || !label[tipo]) throw new Error('Informe canal (instagram/linkedin) e tipo válido.');
  const lead = await findLead(ctx, args);
  if (!lead) throw new Error('Lead não encontrado no OxySDR.');
  const det = typeof args.detalhe === 'string' && args.detalhe.trim() ? `: ${args.detalhe.trim().slice(0, 300)}` : '.';
  await activity(ctx.db, ctx.ownerId, lead.id, 'note_added', `${canal}: ${label[tipo]} (informado pelo Muse)${det}`, { canal: args.canal, tipo });
  if (tipo === 'conexao_aceita') {
    await ctx.db.from('leads').update({ next_action: 'Conexão aceita no LinkedIn: enviar a primeira mensagem.', next_action_at: new Date().toISOString() }).eq('owner_id', ctx.ownerId).eq('id', lead.id).in('stage', ['novo', 'qualificado', 'contato_preparado', 'contatado', 'em_cadencia', 'sem_resposta']);
  }
  return { data: { lead_id: lead.id, ok: true }, text: `Registrado: ${label[tipo]} (${canal}).`, summary: `${tipo} ${canal}` };
}


/** Ação que o Muse escolheu sozinho (sem item na fila): entra já como feita/descartada. */
async function novoEngajamento(ctx: Ctx, it: Row, status: string, valid: Set<string>): Promise<Row> {
  const canal = it.canal === 'linkedin' ? 'linkedin' : it.canal === 'instagram' ? 'instagram' : '';
  const tipo = ['comentario', 'convite', 'mensagem'].includes(String(it.tipo)) ? String(it.tipo) : '';
  const texto = typeof it.texto_usado === 'string' ? it.texto_usado.trim().slice(0, 3000) : '';
  const motivo = typeof it.motivo === 'string' ? it.motivo.trim().slice(0, 500) : '';
  const perfil = typeof it.perfil === 'string' ? it.perfil.trim().slice(0, 500) : '';
  const post = typeof it.post === 'string' ? it.post.trim().slice(0, 500) : '';
  if (!canal || !tipo) return { ok: false, motivo: 'informe canal (instagram/linkedin) e tipo (comentario/convite/mensagem)' };
  if (status === 'feita' && !texto && tipo !== 'convite') return { ok: false, motivo: 'informe o texto_usado' };
  const lead = await findLead(ctx, it);
  const handle = igHandle(perfil);
  const title = String(it.empresa ?? '').trim().slice(0, 160) || (handle ? `@${handle}` : perfil || 'Perfil');
  const now = new Date().toISOString();
  const { data, error } = await ctx.db
    .from('engagement_queue')
    .insert({
      owner_id: ctx.ownerId,
      channel: canal,
      kind: tipo,
      lead_id: lead?.id ?? null,
      company_id: lead?.company_id ?? null,
      title,
      profile_url: perfil ? (/^https?:\/\//.test(perfil) ? perfil : handle ? `https://www.instagram.com/${handle}/` : null) : null,
      target_url: /^https?:\/\//.test(post) ? post : null,
      context: 'Escolhido pelo Muse',
      suggestion: texto || motivo || '(convite sem mensagem)',
      final_text: status === 'feita' ? texto || null : motivo || null,
      status,
      for_date: todaySP(),
      done_at: now,
      done_via: 'muse',
      account_id: typeof it.conta_id === 'string' && valid.has(it.conta_id) ? it.conta_id : null,
    })
    .select('id')
    .single();
  if (error || !data) return { ok: false, motivo: error?.message ?? 'falha ao gravar' };
  if (lead && status === 'feita') {
    const what = { comentario: 'Comentário', convite: 'Convite de conexão', mensagem: 'Mensagem' }[tipo];
    await activity(ctx.db, ctx.ownerId, lead.id, 'message_sent', `${what} no ${canal === 'linkedin' ? 'LinkedIn' : 'Instagram'} feito pelo Muse`, { canal, tipo, texto: texto || null });
    await ctx.db.from('leads').update({ last_contact_at: now }).eq('owner_id', ctx.ownerId).eq('id', lead.id);
  }
  return { id: data.id, ok: true, status, lead_id: lead?.id ?? null };
}


// ---------- Direct do Instagram oficial (Instagram Agent) ----------

async function museHandles(ctx: Ctx): Promise<boolean> {
  const { data } = await ctx.db.from('instagram_settings').select('enabled, criteria').eq('owner_id', ctx.ownerId).maybeSingle();
  return !!data?.enabled && (data.criteria as Row | null)?.museHandles === true;
}
const NOT_ON = 'O atendimento do Direct pelo Muse está desligado. Ligue em OxySDR → Instagram Agent → Configurações → "O Muse cuida das conversas".';
const uuid = (v: unknown) => (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : '');

async function igConversas(ctx: Ctx, args: Row): Promise<ToolOut> {
  if (!(await museHandles(ctx))) throw new Error(NOT_ON);
  const limite = Math.min(30, Math.max(1, Number(args.limite) || 15));
  const { data: convs, error } = await ctx.db
    .from('instagram_conversations')
    .select('id, username, name, status, classification, summary, lead_id, last_inbound_at, last_message_at')
    .eq('owner_id', ctx.ownerId)
    .eq('status', 'aberta')
    .or('classification.is.null,classification.neq.opt_out')
    .order('last_message_at', { ascending: false })
    .limit(60);
  if (error) throw new Error(error.message);
  const out: Row[] = [];
  for (const c of convs ?? []) {
    if (out.length >= limite) break;
    const { data: msgs } = await ctx.db
      .from('instagram_messages')
      .select('direction, body, status, created_at')
      .eq('conversation_id', c.id)
      .in('status', ['recebida', 'enviada'])
      .order('created_at', { ascending: false })
      .limit(15);
    const list = (msgs ?? []).reverse();
    const last = list[list.length - 1];
    const pendente = !!last && last.direction === 'entrada';
    if (args.so_pendentes !== false && !pendente) continue;
    out.push({
      conversa_id: c.id,
      perfil: c.username ? `@${c.username}` : null,
      nome: c.name,
      classificacao: c.classification,
      resumo: c.summary,
      lead_id: c.lead_id,
      janela_24h_aberta: windowOpen(c.last_inbound_at),
      mensagens: list.map((m: Row) => ({ de: m.direction === 'entrada' ? 'pessoa' : 'oxycom', texto: (m.body ?? '').slice(0, 1500), em: m.created_at })),
    });
  }
  const text = out.length
    ? out.map((c) => `- ${c.perfil ?? c.nome ?? c.conversa_id}${c.janela_24h_aberta ? '' : ' (janela fechada)'}: "${(c.mensagens.at(-1)?.texto ?? '').slice(0, 120)}"`).join('\n')
    : 'Nenhuma conversa esperando resposta.';
  return { data: { total: out.length, conversas: out }, text, summary: `${out.length} conversas` };
}

async function igResponder(ctx: Ctx, args: Row): Promise<ToolOut> {
  if (!(await museHandles(ctx))) throw new Error(NOT_ON);
  const id = uuid(args.conversa_id);
  const texto = typeof args.texto === 'string' ? args.texto : '';
  if (!id || !texto.trim()) throw new Error('Informe conversa_id e texto.');
  const cfg = metaConfig();
  if (!cfg) throw new Error('A integração com a Meta não está configurada no OxySDR.');
  const r = await sendText(ctx.db, cfg, ctx.ownerId, id, texto, null, { auto: true }, { openToken: (x: string) => openToken(x) });
  if (!r.ok) throw new Error(r.error);
  return { data: { enviada: true, mensagem_id: r.messageId }, text: 'Resposta enviada no Direct.', summary: 'resposta no Direct' };
}

async function igClassificar(ctx: Ctx, args: Row): Promise<ToolOut> {
  if (!(await museHandles(ctx))) throw new Error(NOT_ON);
  const id = uuid(args.conversa_id);
  if (!id) throw new Error('Informe conversa_id.');
  const CLS = ['interessado', 'reuniao', 'duvida', 'suporte', 'nao_interessado', 'opt_out', 'outro'];
  const patch: Row = {};
  if (CLS.includes(String(args.classificacao))) patch.classification = args.classificacao;
  if (typeof args.resumo === 'string' && args.resumo.trim()) patch.summary = args.resumo.trim().slice(0, 600);
  if (Object.keys(patch).length) {
    const { error } = await ctx.db.from('instagram_conversations').update(patch).eq('owner_id', ctx.ownerId).eq('id', id);
    if (error) throw new Error(error.message);
  }
  const feito: string[] = Object.keys(patch).length ? ['classificada'] : [];
  let leadId: string | null = null;
  if (args.virar_lead === true) {
    const r = await toLead(ctx.db, ctx.ownerId, id, null, patch.summary ? { summary: patch.summary } as never : null);
    leadId = r.leadId;
    if (leadId) feito.push(r.created ? 'lead criado' : 'ligada ao lead');
  }
  if (args.precisa_humano === true) {
    if (await setHuman(ctx.db, ctx.ownerId, id, true, null)) feito.push('passada para a equipe (tarefa criada)');
  }
  return { data: { ok: true, feito, lead_id: leadId }, text: feito.length ? `Feito: ${feito.join(', ')}.` : 'Nada mudou.', summary: feito.join(', ') || 'sem mudança' };
}


// ---------- atualizar_lead / definir_proximo_passo ----------

const STAGES_OK = ['novo', 'qualificado', 'em_cadencia', 'contato_preparado', 'contatado', 'respondeu', 'interessado', 'reuniao', 'proposta', 'cliente', 'nao_interessado', 'sem_resposta', 'descartado'];

async function leadCompleto(ctx: Ctx, id: string): Promise<Row | null> {
  const { data } = await ctx.db
    .from('leads')
    .select('id, stage, origin, tags, contact_name, next_action, next_action_at, last_activity_at, created_at, companies(id, legal_name, trade_name, segment, city, state, website, phone, instagram, linkedin)')
    .eq('owner_id', ctx.ownerId)
    .eq('id', id)
    .maybeSingle();
  if (!data) return null;
  const c = (data.companies ?? {}) as Row;
  return {
    lead_id: data.id,
    empresa: c.trade_name || c.legal_name,
    razao_social: c.legal_name ?? null,
    segmento: c.segment ?? null,
    cidade: c.city ?? null,
    uf: c.state?.trim() || null,
    site: c.website ?? null,
    telefone: c.phone ?? null,
    instagram: c.instagram ?? null,
    linkedin: c.linkedin ?? null,
    contato: data.contact_name ?? null,
    etapa: data.stage,
    origem: data.origin,
    proximo_passo: data.next_action ?? null,
    data_proximo_passo: data.next_action_at ? String(data.next_action_at).slice(0, 10) : null,
    ultima_atividade: data.last_activity_at,
    criado_em: data.created_at,
  };
}

async function atualizarLead(ctx: Ctx, args: Row): Promise<ToolOut> {
  const id = uuid(args.lead_id);
  if (!id) throw new Error('Informe um lead_id válido.');
  const { data: lead } = await ctx.db.from('leads').select('id, company_id, stage').eq('owner_id', ctx.ownerId).eq('id', id).maybeSingle();
  if (!lead) throw new Error('Lead não encontrado no OxySDR.');
  const t = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const comp: Row = {};
  const prov: string[] = [];
  const mudou: string[] = [];
  if (t(args.empresa, 160)) { comp.trade_name = t(args.empresa, 160); prov.push('tradeName'); mudou.push('empresa'); }
  if (t(args.segmento, 80)) { comp.segment = t(args.segmento, 80); prov.push('segment'); mudou.push('segmento'); }
  if (t(args.cidade, 80)) { comp.city = t(args.cidade, 80); prov.push('city'); mudou.push('cidade'); }
  if (args.uf !== undefined) {
    const uf = String(args.uf ?? '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(uf)) throw new Error('uf deve ser a sigla do estado, ex.: SP.');
    comp.state = uf; prov.push('state'); mudou.push('uf');
  }
  if (t(args.site, 300)) {
    const d = siteDomain(t(args.site, 300));
    if (!d) throw new Error('site inválido.');
    comp.website = `https://${d}`; prov.push('website'); mudou.push('site');
  }
  if (t(args.telefone, 40)) { comp.phone = t(args.telefone, 40); prov.push('phone'); mudou.push('telefone'); }
  const leadPatch: Row = {};
  if (t(args.contato, 80)) { leadPatch.contact_name = t(args.contato, 80); mudou.push('contato'); }
  if (args.etapa !== undefined) {
    if (!STAGES_OK.includes(String(args.etapa))) throw new Error(`etapa inválida. Use: ${STAGES_OK.join(', ')}.`);
    if (args.etapa !== lead.stage) { leadPatch.stage = args.etapa; mudou.push('etapa'); }
  }
  if (!mudou.length && !t(args.motivo)) throw new Error('Nada para atualizar: envie pelo menos um campo.');
  if (Object.keys(comp).length) {
    const { data: cur } = await ctx.db.from('companies').select('field_provenance').eq('id', lead.company_id).maybeSingle();
    comp.field_provenance = { ...((cur?.field_provenance as Row) ?? {}), ...Object.fromEntries(prov.map((k) => [k, 'muse'])) };
    const { error } = await ctx.db.from('companies').update(comp).eq('owner_id', ctx.ownerId).eq('id', lead.company_id);
    if (error) throw new Error(error.message);
  }
  if (Object.keys(leadPatch).length) {
    // A mudança de etapa grava a própria atividade (trigger do banco), como no resto do OxySDR.
    const { error } = await ctx.db.from('leads').update(leadPatch).eq('owner_id', ctx.ownerId).eq('id', id);
    if (error) throw new Error(error.message);
  }
  const motivo = t(args.motivo, 600);
  if (mudou.length || motivo) {
    await activity(ctx.db, ctx.ownerId, id, 'lead_updated', `Atualizado pelo Muse${mudou.length ? ` (${mudou.join(', ')})` : ''}${motivo ? `: ${motivo}` : '.'}`, { campos: mudou, motivo: motivo ?? null });
  }
  const out = await leadCompleto(ctx, id);
  return {
    data: { lead: out, campos_atualizados: mudou },
    text: `Lead atualizado${mudou.length ? ` (${mudou.join(', ')})` : ''}: ${out?.empresa} · ${out?.segmento ?? '—'} · ${out?.cidade ?? '—'}/${out?.uf ?? '—'} · etapa ${out?.etapa}.`,
    summary: `lead atualizado: ${mudou.join(', ') || 'só motivo'}`,
  };
}

async function definirProximoPasso(ctx: Ctx, args: Row): Promise<ToolOut> {
  const id = uuid(args.lead_id);
  const passo = typeof args.proximo_passo === 'string' ? args.proximo_passo.trim().slice(0, 300) : '';
  const data = typeof args.data_proximo_passo === 'string' ? args.data_proximo_passo.trim() : '';
  if (!id || !passo) throw new Error('Informe lead_id e proximo_passo.');
  const m = data.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m || Number.isNaN(Date.parse(m[1]))) throw new Error('data_proximo_passo deve ser uma data ISO, ex.: 2027-02-04.');
  const { data: lead } = await ctx.db.from('leads').select('id').eq('owner_id', ctx.ownerId).eq('id', id).maybeSingle();
  if (!lead) throw new Error('Lead não encontrado no OxySDR.');
  // Meio-dia em São Paulo: a data não "pula" de dia por fuso.
  const at = new Date(`${m[1]}T12:00:00-03:00`).toISOString();
  const { error } = await ctx.db.from('leads').update({ next_action: passo, next_action_at: at }).eq('owner_id', ctx.ownerId).eq('id', id);
  if (error) throw new Error(error.message);
  const resp = typeof args.responsavel === 'string' && args.responsavel.trim() ? args.responsavel.trim().slice(0, 80) : null;
  const obs = typeof args.observacao === 'string' && args.observacao.trim() ? args.observacao.trim().slice(0, 600) : null;
  await activity(
    ctx.db,
    ctx.ownerId,
    id,
    'note_added',
    `Próximo passo (Muse): ${passo} — ${m[1].split('-').reverse().join('/')}${resp ? ` · responsável: ${resp}` : ''}${obs ? ` · ${obs}` : ''}`,
    { proximo_passo: passo, data: m[1], responsavel: resp, observacao: obs },
  );
  const out = await leadCompleto(ctx, id);
  return {
    data: { lead: out, responsavel: resp, observacao: obs },
    text: `Próximo passo definido para ${out?.empresa}: ${passo} em ${m[1]}.`,
    summary: `próximo passo ${m[1]}`,
  };
}


// ---------- tarefas ----------

async function consultarTarefas(ctx: Ctx, args: Row): Promise<ToolOut> {
  const limite = Math.min(100, Math.max(1, Number(args.limite) || 30));
  const status = args.status === 'concluida' || args.status === 'todas' ? args.status : 'aberta';
  let q = ctx.db
    .from('tasks')
    .select('id, title, description, owner_name, due_at, status, source, lead_id, created_at, done_at, leads(contact_name, stage, companies(legal_name, trade_name))')
    .eq('owner_id', ctx.ownerId)
    .order(status === 'concluida' ? 'done_at' : 'due_at', { ascending: status !== 'concluida', nullsFirst: false })
    .limit(limite);
  if (status !== 'todas') q = q.eq('status', status);
  const lid = uuid(args.lead_id);
  if (lid) q = q.eq('lead_id', lid);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const now = Date.now();
  const tarefas = (data ?? []).map((t: Row) => ({
    tarefa_id: t.id,
    titulo: t.title,
    descricao: t.description ?? null,
    responsavel: t.owner_name ?? null,
    prazo: t.due_at,
    atrasada: t.status === 'aberta' && !!t.due_at && Date.parse(t.due_at) < now,
    status: t.status,
    origem: t.source,
    lead_id: t.lead_id,
    empresa: t.leads?.companies?.trade_name || t.leads?.companies?.legal_name || null,
    contato: t.leads?.contact_name ?? null,
    etapa: t.leads?.stage ?? null,
    concluida_em: t.done_at,
  }));
  const text = tarefas.length
    ? tarefas.map((t: Row) => `- ${t.titulo}${t.empresa ? ` (${t.empresa})` : ''}${t.prazo ? ` · prazo ${String(t.prazo).slice(0, 10)}` : ''}${t.atrasada ? ' · atrasada' : ''}`).join('\n')
    : 'Nenhuma tarefa encontrada.';
  return { data: { total: tarefas.length, tarefas }, text, summary: `${tarefas.length} tarefas` };
}

async function concluirTarefa(ctx: Ctx, args: Row): Promise<ToolOut> {
  const id = uuid(args.tarefa_id);
  if (!id) throw new Error('Informe tarefa_id.');
  const reabrir = args.reabrir === true;
  const { data: t, error } = await ctx.db
    .from('tasks')
    .update(reabrir ? { status: 'aberta', done_at: null } : { status: 'concluida', done_at: new Date().toISOString() })
    .eq('owner_id', ctx.ownerId)
    .eq('id', id)
    .select('id, title, status, lead_id, done_at')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!t) throw new Error('Tarefa não encontrada.');
  const obs = typeof args.observacao === 'string' && args.observacao.trim() ? args.observacao.trim().slice(0, 600) : null;
  if (t.lead_id) {
    await activity(ctx.db, ctx.ownerId, t.lead_id, 'note_added', `${reabrir ? 'Tarefa reaberta' : 'Tarefa concluída'} pelo Muse: ${t.title}${obs ? ` — ${obs}` : ''}`, { tarefa_id: t.id });
  }
  return {
    data: { tarefa_id: t.id, titulo: t.title, status: t.status, concluida_em: t.done_at },
    text: `${reabrir ? 'Reaberta' : 'Concluída'}: ${t.title}.`,
    summary: `${reabrir ? 'reaberta' : 'concluída'}: ${String(t.title).slice(0, 60)}`,
  };
}


// ---------- "O Beelie errou?" ----------

async function reportarErroBeelie(ctx: Ctx, args: Row): Promise<ToolOut> {
  const id = uuid(args.lead_id);
  const desc = typeof args.descricao_erro === 'string' ? args.descricao_erro.replace(/\s+/g, ' ').trim() : '';
  if (!id || !desc) throw new Error('Informe lead_id e descricao_erro.');
  const { data: lead } = await ctx.db.from('leads').select('id, beelie, stage, next_action').eq('owner_id', ctx.ownerId).eq('id', id).maybeSingle();
  if (!lead) throw new Error('Lead não encontrado no OxySDR.');
  const now = new Date().toISOString();
  const cur = readIntel(lead.beelie, now);
  const st = String(args.estagio_conversa_esperado ?? '');
  const tp = String(args.temperatura_esperada ?? '');
  const to = {
    stage: (BEELIE_STAGES.some((x) => x.id === st && x.id !== 'reuniao') ? st : cur.stage) as BeelieStage,
    temperature: (['frio', 'morno', 'quente'].includes(tp) ? tp : cur.temperature) as Temperature,
  };
  let tarefa: Row | null = null;
  const tid = uuid(args.tarefa_id);
  if (tid) {
    const { data } = await ctx.db.from('tasks').select('id, title, status').eq('owner_id', ctx.ownerId).eq('id', tid).maybeSingle();
    if (!data) throw new Error('tarefa_id não encontrada.');
    tarefa = data;
  }
  const etapa = typeof args.classificacao_esperada === 'string' && args.classificacao_esperada.trim() ? args.classificacao_esperada.trim() : null;
  const passo = typeof args.proximo_passo_esperado === 'string' && args.proximo_passo_esperado.trim() ? args.proximo_passo_esperado.trim().slice(0, 200) : null;
  // O motivo é o que o Beelie lê nas próximas classificações: o certo vem primeiro, para não ser cortado.
  const reason = [etapa ? `Etapa certa: ${etapa}.` : '', passo ? `Próximo passo certo: ${passo}.` : '', desc].filter(Boolean).join(' ');
  // Mesma mensagem que o botão usa: a última resposta do lead (o que o Beelie leu).
  const { data: msg } = await ctx.db.from('inbound_messages').select('body').eq('lead_id', id).order('received_at', { ascending: false }).limit(1);
  const beelie = applyCorrection(lead.beelie, to, { leadText: msg?.[0]?.body ?? undefined, reason }, now);
  const c = beelie.corrections![0];
  const { error } = await ctx.db.from('leads').update({ beelie }).eq('owner_id', ctx.ownerId).eq('id', id);
  if (error) throw new Error(error.message);
  await activity(
    ctx.db,
    ctx.ownerId,
    id,
    'lead_updated',
    `Classificação do assistente corrigida: ${correctionLabel(c, 'O assistente')}${c.reason ? ` (${c.reason})` : ''} — informado pelo Muse`,
    {
      kind: 'beelie_correction',
      from: c.from,
      to: c.to,
      descricao_erro: desc,
      classificacao_esperada: etapa,
      proximo_passo_esperado: passo,
      tarefa_id: tarefa?.id ?? null,
    },
  );
  return {
    data: {
      registrado: true,
      correcao_em: c.at,
      de: c.from,
      para: c.to,
      motivo_registrado: c.reason ?? null,
      lead: { lead_id: id, etapa_atual: lead.stage, proximo_passo_atual: lead.next_action ?? null },
      tarefa: tarefa ? { tarefa_id: tarefa.id, titulo: tarefa.title, status: tarefa.status } : null,
    },
    text:
      `Correção registrada no lead: ${correctionLabel(c, 'Beelie')}. O Beelie vai usar como exemplo.` +
      (etapa && etapa !== lead.stage ? ` A etapa do CRM continua "${lead.stage}": use atualizar_lead para mudar para "${etapa}".` : '') +
      (tarefa && tarefa.status === 'aberta' ? ` A tarefa "${tarefa.title}" continua aberta: use concluir_tarefa se ela não fizer sentido.` : ''),
    summary: 'erro do Beelie registrado',
  };
}

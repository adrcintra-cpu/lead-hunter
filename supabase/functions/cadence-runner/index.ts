// Edge Function `cadence-runner` — executa as etapas vencidas das cadências.
// Chamada pelo agendador (pg_cron, a cada 5 min) com o header Authorization: Bearer <CRON_SECRET>.
// Usa a service role (no servidor): processa as inscrições de todos os usuários, respeitando
// opt-out, opt-in de WhatsApp e a janela de envio de cada perfil.

import { adminClient, runDue } from '../_shared/automation/engine.ts';
import { timingSafeEqual } from '../_shared/channels/metaWhatsapp.ts';
import { closeSilentNavigations } from '../_shared/automation/menuNavDb.ts';
import { likeDue } from '../_shared/engagement/likes.ts';
import { flagUnanswered } from '../_shared/automation/unanswered.ts';
import { sendDeferredReplies } from '../_shared/automation/deferredReplies.ts';
import { reviewInterested } from '../_shared/automation/reviewInterested.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Método não permitido', { status: 405 });
  const secret = Deno.env.get('CRON_SECRET');
  const auth = req.headers.get('Authorization') ?? '';
  if (!secret || !timingSafeEqual(auth, `Bearer ${secret}`)) return new Response('Não autorizado', { status: 401 });
  try {
    const db = adminClient();
    const summary = await runDue(db);
    // Navegações em menu paradas há 24 h: encerra como "sem resposta" e passa para você.
    const silentNavs = await closeSilentNavigations(db).catch(() => 0);
    // Curtida automática no Instagram (só para quem ligou; 1 por vez, com intervalo e limite diário)
    const likes = await likeDue(db).catch(() => ({ liked: 0, skipped: 0 }));
    // Lead respondeu e ficou sem réplica há mais de 1 hora: tarefa urgente no mesmo dia.
    // Respostas que chegaram fora do horário: o BEELIE envia sozinho quando o horário abre.
    const deferred = await sendDeferredReplies(db).catch(() => 0);
    const unanswered = await flagUnanswered(db).catch(() => 0);
    // Revisão única dos leads em "interessado" (10/12/2026), alguns por rodada.
    const reviewed = await reviewInterested(db).catch(() => 0);
    // Fila diária de perfis para engajar (Instagram/LinkedIn): pronta às 7h de Brasília, todo dia.
    let engagement: unknown = null;
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    if (hm >= '07:00' && hm < '07:15') {
      const url = `${Deno.env.get('SUPABASE_URL')}/functions/v1/engagement`;
      engagement = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: '{}' })
        .then((r) => r.json())
        .catch((e) => ({ error: String(e) }));
    }
    return Response.json({ ...summary, silentNavs, likes, engagement, deferred, unanswered, reviewed });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
});

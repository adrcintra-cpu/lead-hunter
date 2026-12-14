// Classificação de respostas por regras (fallback quando a IA não está disponível)
// e preenchimento de templates com dados reais do lead.

import { CATEGORY_TO_CLASS, REPLY_CATEGORIES, type ContextField, type ReplyAnalysis, type ReplyCategory, type ReplyClass } from './types.ts';

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

const RULES: { cat: ReplyCategory; re: RegExp; confidence: number }[] = [
  { cat: 'sem_contato', re: /\b(parar|pare|remov|descadastr|sair da lista|nao (me )?(mande|envie|mandem|enviem|contate|procure)|nao quero (mais )?receber|nao (entre|entrem) (mais )?em contato|stop|unsubscribe|lgpd)/, confidence: 0.9 },
  { cat: 'ausente', re: /(ferias|fora do escritorio|ausente ate|estou ausente|out of office|retorno (no dia|em)|resposta automatica)/, confidence: 0.85 },
  { cat: 'posteriormente', re: /(mais (pra|para) frente|outro momento|proximo (mes|ano|semestre)|depois d[oa]s? |me (procure|chame|procura|chama) (em|no|na|daqui|depois|mais)|retorne (em|no|na|daqui|depois)|daqui a? ?(uns|alguns)? ?\d* ?(dias|semanas|meses)|agora nao|nao e (o )?momento|no momento nao|fim do ano|ano que vem)/, confidence: 0.75 },
  { cat: 'nao_interessado', re: /(nao (tenho|temos) interesse|sem interesse|nao (preciso|precisamos)|nao (me|nos|lhe|te) interessa|nao interessa|agradeco,? mas|obrigad[oa],? mas nao|dispenso|nao quero\b)/, confidence: 0.85 },
  { cat: 'reuniao', re: /(reuniao|agendar|marcar (uma )?(conversa|call|horario)|ligacao|me liga|pode (me )?ligar|\bcall\b|(qual|que|melhor|um|algum|seu) horario|horario (bom|livre|disponivel|pra|para (conversar|falar|uma))|disponivel (amanha|segunda|terca|quarta|quinta|sexta)|semana que vem)/, confidence: 0.8 },
  { cat: 'orcamento', re: /(orcamento|cotacao|quanto custa|qual (o )?(valor|preco)|valores|precos?\b|tabela de preco|proposta comercial|manda (uma )?proposta)/, confidence: 0.8 },
  { cat: 'objecao', re: /(muito caro|caro demais|ja (temos|possuimos|usamos|trabalhamos com)|sem (verba|budget|orcamento)|nao temos (verba|budget)|fornecedor|contrato (vigente|com))/, confidence: 0.7 },
  { cat: 'informacoes', re: /(mais informac|como funciona|me (envie|manda|mande|passa) (mais )?(detalhes|material|informac|apresentacao|catalogo)|pode (me )?(enviar|mandar|explicar)|quero saber|gostaria de saber|catalogo|portfolio)/, confidence: 0.75 },
  { cat: 'interessado', re: /(interess|gostei|quero|pode ser|vamos conversar|faz sentido|\bbora\b|\btop\b|legal,? (vamos|pode))/, confidence: 0.7 },
];

/** Próxima ação sugerida para cada categoria (usada pelas regras e quando a IA não sugere). */
export const DEFAULT_ACTION: Record<ReplyCategory, string> = {
  interessado: 'Responder pessoalmente e propor uma conversa.',
  informacoes: 'Enviar as informações pedidas (apresentação ou material).',
  orcamento: 'Preparar e enviar o orçamento.',
  reuniao: 'Responder com 2 ou 3 horários para a reunião.',
  objecao: 'Responder à objeção com um argumento ou caso de uso, sem insistir.',
  posteriormente: 'Retomar o contato na data combinada.',
  nao_interessado: 'Agradecer e encerrar a prospecção.',
  sem_contato: 'Não entrar mais em contato.',
  nao_identificado: 'Responder com uma pergunta simples e confirmar quem cuida da área (nome e contato).',
  ausente: 'Aguardar o retorno da pessoa; a cadência continua.',
};

/** Prazo de retorno quando a pessoa pede para falar depois (dias). */
export function followUpDaysFrom(text: string): number | undefined {
  const t = norm(text);
  const m = /(\d+)\s*(dias|semanas|meses)/.exec(t);
  if (m) return Number(m[1]) * (m[2] === 'dias' ? 1 : m[2] === 'semanas' ? 7 : 30);
  if (/proxima semana|semana que vem/.test(t)) return 7;
  if (/proximo mes|mes que vem/.test(t)) return 30;
  if (/proximo semestre/.test(t)) return 180;
  if (/ano que vem|proximo ano/.test(t)) return 90;
  return undefined;
}

/** Análise por regras (modo de teste e reserva quando a IA não responde). */
export function analyzeReplyRules(text: string): ReplyAnalysis {
  const t = norm(text);
  const hit = RULES.find((r) => r.re.test(t));
  // Pergunta solta ("quem fala?", "do que se trata?") não é pedido de informação sobre a oferta.
  const category: ReplyCategory = hit ? hit.cat : 'nao_identificado';
  const confidence = hit ? hit.confidence : 0.4;
  return {
    category,
    classification: CATEGORY_TO_CLASS[category],
    confidence,
    summary: summarize(text),
    suggestedAction: DEFAULT_ACTION[category],
    followUpDays: category === 'posteriormente' ? followUpDaysFrom(text) ?? 30 : undefined,
  };
}

/** Compatibilidade: devolve só a classificação antiga. */
export function classifyReplyRules(text: string): { classification: ReplyClass; confidence: number; summary: string } {
  const a = analyzeReplyRules(text);
  return { classification: a.classification, confidence: a.confidence, summary: a.summary };
}

/** Normaliza a saída da IA (inclusive de uma versão antiga da função, que só devolvia a classificação). */
export function normalizeAnalysis(raw: Partial<ReplyAnalysis> & { classification?: ReplyClass }, text: string): ReplyAnalysis {
  const fallback = analyzeReplyRules(text);
  let category = raw.category && REPLY_CATEGORIES.includes(raw.category) ? raw.category : undefined;
  if (!category && raw.classification) {
    const fromOld: Record<ReplyClass, ReplyCategory> = { interessado: 'interessado', reuniao: 'reuniao', duvida: 'informacoes', nao_interessado: 'nao_interessado', opt_out: 'sem_contato', ausente: 'ausente', outro: 'nao_identificado' };
    category = fromOld[raw.classification];
  }
  category ??= fallback.category;
  const days = Number(raw.followUpDays);
  return {
    category,
    classification: CATEGORY_TO_CLASS[category],
    confidence: typeof raw.confidence === 'number' ? Math.max(0, Math.min(1, raw.confidence)) : fallback.confidence,
    summary: raw.summary?.trim() || fallback.summary,
    suggestedAction: raw.suggestedAction?.trim() || DEFAULT_ACTION[category],
    followUpDays: category === 'posteriormente' ? (days > 0 ? Math.round(days) : fallback.followUpDays ?? 30) : undefined,
  };
}

function summarize(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 120 ? `${one.slice(0, 117)}…` : one;
}

export interface TemplateData {
  empresa?: string;
  nome?: string;
  cargo?: string;
  cidade?: string;
  estado?: string;
  segmento?: string;
  site?: string;
  remetente?: string;
  minha_empresa?: string;
  oferta?: string;
}

const LABELS: Record<keyof TemplateData, string> = {
  empresa: 'Empresa',
  nome: 'Nome do contato',
  cargo: 'Cargo',
  cidade: 'Cidade',
  estado: 'Estado',
  segmento: 'Segmento',
  site: 'Site',
  remetente: 'Seu nome',
  minha_empresa: 'Sua empresa',
  oferta: 'Sua oferta',
};

/**
 * Troca {{variavel}} pelos dados reais. Variável sem dado vira [VARIAVEL] para o usuário
 * completar: nunca inventamos o valor. Devolve também quais campos foram usados.
 */
export function renderTemplate(tpl: string, data: TemplateData): { text: string; context: ContextField[]; missing: string[] } {
  const used = new Map<string, ContextField>();
  const missing: string[] = [];
  const text = tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
    const k = key as keyof TemplateData;
    const v = data[k];
    if (v) {
      if (!['remetente', 'minha_empresa', 'oferta'].includes(k)) used.set(k, { field: k, label: LABELS[k] ?? k, value: v });
      return v;
    }
    missing.push(key);
    return `[${key.toUpperCase()}]`;
  });
  return { text, context: [...used.values()], missing };
}

// ---------- Regras compartilhadas entre o app (modo de teste) e o servidor ----------

/** Rodapé de descadastro: todo e-mail automático leva (LGPD / boa prática anti-spam). */
export const OPT_OUT_FOOTER = 'Para não receber mais mensagens, responda PARAR.';

export function withOptOutFooter(body: string): string {
  return body.includes(OPT_OUT_FOOTER) ? body : `${body.trimEnd()}\n\n—\n${OPT_OUT_FOOTER}`;
}

/** Separa "Assunto: ..." do corpo gerado pela IA. */
export function parseSubject(raw: string): { subject?: string; body: string } {
  const m = /^Assunto:\s*(.+)\n+/i.exec(raw);
  return m ? { subject: m[1].trim(), body: raw.slice(m[0].length) } : { body: raw };
}

/** Posição do envio dentro da cadência: muda o tom da mensagem. */
export function messageStage(steps: { type: string }[], stepIndex: number): 'primeira' | 'acompanhamento' | 'ultimo' {
  const sends = steps.map((s, i) => (s.type === 'send' ? i : -1)).filter((i) => i >= 0);
  if (stepIndex === sends[0]) return 'primeira';
  if (stepIndex === sends[sends.length - 1] && sends.length > 2) return 'ultimo';
  return 'acompanhamento';
}

/** Sinais da conversa que mostram interesse de verdade (responder, cumprimentar ou perguntar quem é não basta). */
export const HOT_INTENTS = ['interessado', 'pediu_explicacao', 'preco', 'reuniao'];
export interface InterestSignals {
  intent?: string | null;
  temperature?: string | null;
}
/** Sem sinais (versão antiga), mantém o comportamento anterior. */
export function hasRealInterest(s?: InterestSignals | null): boolean {
  return !s || HOT_INTENTS.includes(s.intent ?? '') || s.temperature === 'quente';
}
/**
 * "Interessado" só com sinal real: quem apenas respondeu ("oi", "quem fala?", "ok") fica como
 * resposta sem interesse claro, e o lead não sobe para Interessado.
 */
export function checkInterest<T extends { category: ReplyCategory; classification: ReplyClass; suggestedAction: string }>(cls: T, s?: InterestSignals | null): T {
  if (cls.category !== 'interessado' || hasRealInterest(s)) return cls;
  return { ...cls, category: 'nao_identificado', classification: CATEGORY_TO_CLASS.nao_identificado, suggestedAction: 'Acompanhar a conversa: ainda não há sinal claro de interesse.' };
}

export interface ReplyDecision {
  /** O que fazer com as cadências ativas do lead. */
  enrollments: 'none' | 'stop' | 'pause';
  reason?: string;
  /** Nova etapa. `force` muda mesmo se o lead já estiver mais adiante no funil. */
  stage?: { to: 'interessado' | 'respondeu' | 'nao_interessado'; force: boolean };
  task?: { title: string; description?: string };
  /** Bloquear o contato (opt-out). */
  suppress: boolean;
}

/** Etapas que uma resposta não faz retroceder (exceto recusa/opt-out). */
export const ADVANCED_STAGES = ['cliente', 'proposta', 'reuniao'];

/**
 * O que fazer quando o lead responde, por categoria. Aceita também a classificação antiga
 * (respostas registradas antes desta versão).
 */
export function replyDecision(cat: ReplyCategory | ReplyClass, companyName: string, signals?: InterestSignals | null): ReplyDecision {
  const c: ReplyCategory = cat === 'duvida' ? 'informacoes' : cat === 'opt_out' ? 'sem_contato' : cat === 'outro' ? 'nao_identificado' : (cat as ReplyCategory);
  const pause = (reason: string, to: 'interessado' | 'respondeu', title?: string, description?: string): ReplyDecision => ({
    enrollments: 'pause',
    reason,
    stage: { to, force: false },
    task: title ? { title, description } : undefined,
    suppress: false,
  });
  switch (c) {
    case 'ausente':
      return { enrollments: 'none', suppress: false }; // resposta automática: a cadência segue
    case 'sem_contato':
      return { enrollments: 'stop', reason: 'pediu para não receber mensagens (opt-out)', stage: { to: 'nao_interessado', force: true }, suppress: true };
    case 'nao_interessado':
      return { enrollments: 'stop', reason: 'lead não tem interesse', stage: { to: 'nao_interessado', force: true }, suppress: false };
    case 'interessado':
      return pause('lead respondeu com interesse', 'interessado', `Responder ${companyName} — interessado`, 'A IA classificou a resposta como interesse. Responda pessoalmente.');
    case 'informacoes':
      // Pedir detalhes só conta como interesse quando a conversa mostra isso (não "quem é você?").
      return pause('lead pediu informações', hasRealInterest(signals) ? 'interessado' : 'respondeu', `Enviar informações para ${companyName}`, 'O lead pediu mais informações.');
    case 'orcamento':
      return pause('lead pediu orçamento', 'interessado', `Enviar orçamento para ${companyName}`, 'O lead pediu valores ou orçamento.');
    case 'reuniao':
      return pause('lead pediu reunião', 'interessado', `Agendar reunião com ${companyName}`, 'O lead pediu reunião ou ligação.');
    case 'objecao':
      return pause('lead apresentou uma objeção', 'respondeu', `Tratar objeção de ${companyName}`);
    case 'posteriormente':
      // Sem tarefa: o próximo contato fica agendado na data combinada.
      return pause('lead pediu para falar depois', 'respondeu');
    default:
      return pause('lead respondeu', 'respondeu', `Ler resposta de ${companyName}`, 'Respondeu, mas ainda sem sinal claro de interesse.');
  }
}

/**
 * Site da empresa a partir da base de conhecimento do assistente (linha "Site: oxycom.tech").
 * Sem a linha, nada é inventado.
 */
export function siteFromKnowledge(knowledge?: string | null): string | null {
  const m = /^\s*(?:site|website)\s*:\s*(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/\S*)?\s*$/im.exec(knowledge ?? '');
  return m ? `https://${m[1].toLowerCase()}${m[2] ?? ''}` : null;
}

/**
 * Instagram da empresa a partir da base de conhecimento (linha "Instagram: https://www.instagram.com/perfil/"
 * ou "Instagram: @perfil"). Sem a linha, nada é inventado.
 */
export function instagramFromKnowledge(knowledge?: string | null): string | null {
  const m = /^\s*instagram\s*:\s*(?:(?:https?:\/\/)?(?:www\.)?instagram\.com\/|@)?([a-z0-9._]{1,30})\/?\s*$/im.exec(knowledge ?? '');
  return m ? `https://www.instagram.com/${m[1].toLowerCase()}/` : null;
}

/** Intenções que fecham a conversa do Beelie (despedida, conversa marcada, passou para o vendedor). */
export const CLOSING_INTENTS = ['encerrar', 'confirmar_conversa', 'passar_para_vendedor'];

/**
 * Fim de conversa: o Beelie SEMPRE se despede convidando a conhecer o site e o Instagram da empresa
 * (links da base de conhecimento). Fica de fora só o que a própria mensagem já trouxer e quem pediu
 * para não receber mais mensagens (última mensagem do lead).
 */
export function withSiteInvite(body: string, intent: string, site: string | null, _alreadySent: string[] = [], instagram: string | null = null, lastLead?: string | null): string {
  if ((!site && !instagram) || !CLOSING_INTENTS.includes(intent)) return body;
  if (lastLead && analyzeReplyRules(lastLead).category === 'sem_contato') return body;
  const hostOf = (u: string) => u.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '').toLowerCase();
  // O endereço do Instagram contém o nome do site (instagram.com/oxycom.tech): ao procurar o site, ignora links do Instagram.
  const said = (t: string, u: string) => {
    const text = t.toLowerCase();
    return (/instagram\.com\//i.test(u) ? text : text.replace(/instagram\.com\/\S*/g, '')).includes(hostOf(u));
  };
  // Link completo (https://), para virar link clicável no WhatsApp e no e-mail
  const s = site && !said(body, site) ? `https://${hostOf(site)}` : null;
  const ig = instagram && !said(body, instagram) ? instagram : null;
  if (!s && !ig) return body;
  const lines = [s && `Site: ${s}`, ig && `Instagram: ${ig}`].filter(Boolean).join('\n');
  return `${body.trim()}\n\nSe quiser conhecer mais sobre a gente:\n${lines}`;
}

/**
 * Mensagem com cara de atendimento automático (chatbot da empresa do lead): menus, "digite",
 * política de privacidade, avaliação, "não consigo entender"... Usado para o Beelie não ficar
 * conversando com outro robô.
 */
const BOT_PATTERNS = [
  /\bdigite\b/,
  /\bescolha (uma|a) (das )?op[cç]/,
  /\bop[cç][aã]o\s*\d/,
  /\bselecione\b/,
  /\bmenu\b/,
  /\bresponda com\b/,
  /pol[ií]tica de privacidade/,
  /\bn[aã]o (consigo|consegui) (entender|compreender)/,
  /\bn[aã]o entendi (a |sua )?(sua |[uú]ltima )?mensagem/,
  /\b(envi(e|ar)|mande) (novamente )?em texto\b/,
  /\bavalia[cç][aã]o\b/,
  /\bassistente virtual\b/,
  /\batendimento (virtual|autom[aá]tico|digital)\b/,
  /\bmensagem autom[aá]tica\b/,
  /\bresposta autom[aá]tica\b/,
  /\bchat ?bot\b/,
  /\bprotocolo\b/,
  /\bbem[- ]vind[oa](\(o\)|\(a\))? de volta\b/,
  /\bvoc[eê] concorda\b/,
  /\bhor[aá]rio de atendimento\b/,
  /\bem breve (um|uma|nosso|nossa) (atendente|consultor|consultora|especialista)/,
  /\bop[cç][oõ]es v[aá]lidas\b/,
  /\beu sou o whats\b/,
  /\bsou (o|a) (assistente|atendente) (virtual|digital)\b/,
  /\bassistente (virtual|de compras|de vendas|de atendimento)\b/,
  /\bsua experi[eê]ncia (seja|ser[aá]) (simples|r[aá]pida|[aá]gil)/,
  /\b(é|e) s[oó] (chamar|clicar) no (n[uú]mero|link|bot[aã]o)[^.!?]{0,60}(assistente|atendimento|central|sac)\b/,
  /\batendimento (de|das?) seg(unda)?\.?(-feira)? (a|à|até) sex/,
  /\bseg(unda)?\.?(-feira)? (a|à) sex(ta)?\.?(-feira)?,? (das )?\d{1,2} ?h/,
  /\bagradecemos (o seu|seu|pelo) contato\b/,
  /\brespondid[oa] por (i\.? ?a\.?|intelig[eê]ncia artificial)/,
  /\batendente virtual\b/,
  /\bagente virtual\b/,
  /\bcomo n[aã]o (houve|tivemos) (retorno|resposta)\b/,
  /\b(estaremos|vamos|iremos) encerrando (esta|essa|a|o) (conversa|atendimento)\b/,
  /\b(atendimento|conversa) (foi |ser[aá] )?(encerrad[oa]|finalizad[oa]) (por inatividade|automaticamente)\b/,
  /\bquem (come[cç]a|inicia) o atendimento sou eu\b/,
  /\b(eu )?fa[cç]o o primeiro atendimento\b/,
  /\bcomo (podemos|posso) (te |lhe )?ajudar hoje\?.{0,80}\b(cota[cç][aã]o|renova[cç][aã]o|sinistro|2[ªa] via|boleto|suporte|financeiro)\b/,
  /\bselecione (o |a )?(seu |sua )?(departamento|setor|op[cç][aã]o)\b/,
  /^\[bot[oõ]es\]/,
  /\bsou (a|o) [a-zà-ú]+,? (a |o )?(sua |seu )?(assistente|atendente)\b/,
  /\b(sua|a|essa) conversa (ser[aá]|vai ser|est[aá] sendo) (transferida|encaminhada)/,
  /\b(vou|irei|vamos) (te )?(transferir|encaminhar) (voc[eê]|sua conversa|seu atendimento) para (um|uma|o|a) (atendente|consultor|especialista)/,
  // Robô que trata a Oxycom como cliente (pede dados de festa, tatuagem, pedido...).
  /\b(data|dia) (da|do) (sua |seu )?(festa|evento|casamento|anivers[aá]rio)\b/,
  /\b(refer[eê]ncia|ideia) (da|de|para (a )?sua) tatuagem\b/,
  /\bmenores de (18|idade)\b/,
  /\bpara (fazer|realizar) (o |seu )?(pedido|agendamento|or[cç]amento),? (informe|envie|digite|nos envie)\b/,
  /\bretornaremos (o mais breve|em breve|assim que)/,
  /\bresponderemos (a |sua |seu |sua mensagem |seu contato |voc[eê] )?(o mais breve|em breve|assim que)/,
  /\bseja bem[- ]vind[oa] (a|à|ao)\b/,
  /\bdevido (a|à) alta demanda\b/,
  /\bagradece (o |seu |pelo )?contato\b/,
  /\bagradecemos (a |sua |pela )?(sua )?mensagem\b/,
  /\bhor[aá]rio de funcionamento\b/,
  /\b(retorno|entro|entraremos|entramos|retornamos) (em contato )?(o )?mais (breve|r[aá]pido) poss[ií]vel\b/,
  /\b(consultor|atendente|especialista|vendedor)[a-z]* j[aá] foi notificad/,
  /\baguarde (s[oó] )?(mais )?(um|uns|alguns) (momento|instante|minuto)/,
  /\bdeixe (sua|seu|a sua|o seu) (mensagem|recado|nome)/,
  /\b(selecione|escolha|informe) o idioma\b/,
  /\bplease select\b/,
  /\bbem[- ]?vind[oa][, ]+welcome\b/,
  /\bpara agilizar (o |seu |sua )?atendimento\b/,
  /\bconfira (nossas|as nossas) (ofertas|promo)/,
  /\b(digite|responda|envie) (apenas )?o n[uú]mero\b/,
  /\bencaminhando (a |sua |seu |o seu |a sua )?(conversa|atendimento|mensagem|contato|voc[eê])\b/,
  /\bum de nossos (atendentes|consultores|especialistas)\b/,
  /\bbem[- ]?vind[oa](\([ao]\))? (ao|à|a) (nosso )?atendimento\b/,
];

/** Linhas de menu numerado: "1- Comercial", "2) Financeiro", "3. Suporte", "1️⃣ Vendas". */
const MENU_LINE = /^\s*\*?\s*(\d{1,2})\s*(?:\ufe0f?\u20e3|[-–—).:]|\s+-)\s*(.{2,60})$/;

/** Opções de um menu numerado (ao menos 2 linhas seguidas no formato "número + texto"). */
export function menuOptions(text: string): { n: string; label: string }[] {
  const out: { n: string; label: string }[] = [];
  for (const line of text.replace(/^\[Áudio transcrito\]\s*/i, '').split(/\r?\n/)) {
    const m = MENU_LINE.exec(line);
    if (m) out.push({ n: m[1], label: m[2].trim() });
  }
  return out.length >= 2 ? out : [];
}

const MENU_WANT = [/portugu/, /comercial/, /vend(a|e)/, /marketing/, /novos? (clientes?|neg[oó]cios)/, /or[cç]amento/, /falar com (um |uma )?(atendente|consultor|vendedor|pessoa)/, /atendimento/];
const MENU_SKIP = /financeir|cobran|boleto|segunda via|rh\b|recursos humanos|curr[ií]culo|vagas?|trabalhe|suporte t[eé]cnico|ouvidoria|sair|voltar|encerrar/;

/**
 * Qual opção escolher num menu de robô para chegar numa pessoa do comercial:
 * Português, depois Comercial/Vendas/Marketing (ou "falar com atendente"). Sem opção boa: null.
 */
export function pickMenuOption(text: string): { n: string; label: string } | null {
  const opts = menuOptions(text);
  if (!opts.length) return null;
  const low = opts.map((o) => ({ ...o, l: o.label.toLowerCase() }));
  for (const want of MENU_WANT) {
    const hit = low.find((o) => want.test(o.l) && !MENU_SKIP.test(o.l));
    if (hit) return { n: hit.n, label: hit.label };
  }
  return null;
}

/** Recusa educada ("no momento não temos interesse", "agradeço, mas não") — nunca é interesse. */
export function looksRefusal(text: string): boolean {
  const t = text.replace(/^\[Áudio transcrito\]\s*/i, '').toLowerCase();
  return /\b(n[aã]o|sem) (temos |tenho |h[aá] )?(nenhum )?interesse\b|\bn[aã]o (estamos|estou) interessad|\bn[aã]o (precisamos|necessitamos)\b/.test(t);
}

/**
 * O lead pediu algo DA Oxycom (apresentação, contato, material) — não é pedido de orçamento.
 * Preço, valor ou "quanto custa" continuam sendo orçamento.
 */
export function asksForPresentation(text: string): boolean {
  const t = text.toLowerCase();
  if (/\b(quanto (custa|fica|sai)|pre[cç]o|valor(es)?|or[cç]amento (de|do|da|para)|cota[cç][aã]o)\b/.test(t)) return false;
  return /\b(apresenta[cç][aã]o|seu contato|o contato de voc|contato da (oxycom|empresa de voc)|material|portf[oó]lio|mais informa[cç][oõ]es sobre (a |sua |voc)|encaminhar (ao|para o|para a|à) (respons|ger|dir|s[oó]ci|dono|setor))/.test(t);
}

export function looksAutomated(text: string): boolean {
  const t = text.replace(/^\[Áudio transcrito\]\s*/i, '').toLowerCase();
  return BOT_PATTERNS.some((re) => re.test(t)) || menuOptions(text).length >= 3;
}

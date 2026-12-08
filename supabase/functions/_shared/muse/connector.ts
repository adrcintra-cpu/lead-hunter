// Conector do Muse — regras puras (sem rede), para a função `muse-connector` e para os testes.
// MCP (Model Context Protocol) por HTTP: o Muse chama initialize, tools/list e tools/call.
// Nada aqui apaga dados ou envia mensagens: só cadastra prospects e lê resultados.

// deno-lint-ignore no-explicit-any
export type Row = Record<string, any>;

export const MUSE_ORIGIN = 'Muse';
export const MUSE_TAG = 'Muse';
export const MAX_PROSPECTS = 50;
export const SERVER_INFO = { name: 'oxysdr', title: 'OxySDR (Oxycom)', version: '1.0.0' };
export const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const INSTRUCTIONS =
  'Conector do OxySDR, o CRM de prospecção da Oxycom. Use cadastrar_prospects para enviar empresas encontradas ' +
  '(o OxySDR evita duplicidade por @instagram, site, telefone e nome). Use consultar_leads, fila_engajamento_hoje e ' +
  'resultados_semana para acompanhar. O conector não envia mensagens nem apaga nada: o contato é feito pela equipe no OxySDR.';

const STAGES = ['novo', 'qualificado', 'em_cadencia', 'contato_preparado', 'contatado', 'respondeu', 'interessado', 'reuniao', 'proposta', 'cliente', 'nao_interessado', 'sem_resposta', 'descartado'];

export const TOOLS = [
  {
    name: 'cadastrar_prospects',
    title: 'Cadastrar prospects no OxySDR',
    description:
      `Cadastra até ${MAX_PROSPECTS} empresas como leads novos no OxySDR (origem "Muse"). Se a empresa já existir ` +
      '(mesmo @instagram, site, telefone ou nome), não duplica: devolve o lead que já existe e a etapa dele, e completa só os ' +
      'campos que estiverem vazios (segmento, cidade, UF, site, Instagram, telefone, contato). Nunca sobrescreve dado preenchido. ' +
      'Para completar leads já cadastrados, reenvie com os mesmos nomes e os dados novos.',
    inputSchema: {
      type: 'object',
      properties: {
        prospects: {
          type: 'array',
          maxItems: MAX_PROSPECTS,
          items: {
            type: 'object',
            properties: {
              nome: { type: 'string', description: 'Nome da empresa' },
              instagram: { type: 'string', description: '@perfil ou link do Instagram' },
              site: { type: 'string' },
              telefone: { type: 'string', description: 'Telefone ou WhatsApp público da empresa' },
              cidade: { type: 'string' },
              uf: { type: 'string', description: 'Sigla do estado, ex.: SP' },
              segmento: { type: 'string' },
              contato: { type: 'string', description: 'Nome da pessoa de contato, se souber' },
              motivo: { type: 'string', description: 'Por que é um bom prospect (o que o Muse observou)' },
            },
            required: ['nome'],
          },
        },
      },
      required: ['prospects'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'consultar_leads',
    title: 'Consultar leads',
    description: 'Lista leads do OxySDR com etapa, pontuação e última atividade. Não devolve telefones nem conversas.',
    inputSchema: {
      type: 'object',
      properties: {
        origem: { type: 'string', enum: ['muse', 'todas'], description: 'Padrão: muse (só os que o Muse cadastrou)' },
        etapa: { type: 'string', enum: STAGES },
        busca: { type: 'string', description: 'Parte do nome ou do @instagram' },
        limite: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'fila_engajamento_hoje',
    title: 'Fila de engajamento de hoje',
    description: 'Comentários e convites sugeridos para hoje no Instagram e LinkedIn (a equipe envia manualmente).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'resultados_semana',
    title: 'Resultados da semana',
    description: 'Resumo dos últimos 7 dias: prospects do Muse, leads por etapa, respostas, reuniões e engajamento feito.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

// ---------- normalização ----------

export const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function nameKey(s?: string | null): string {
  return fold(s ?? '')
    .replace(/\b(ltda|me|eireli|epp|s\/?a|sa)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** "@Clinica.X", "instagram.com/clinica.x/" → "clinica.x" */
export function igHandle(s?: string | null): string {
  let v = (s ?? '').trim().toLowerCase();
  if (!v) return '';
  v = v.replace(/^https?:\/\//, '').replace(/^(www\.)?(instagram\.com|instagr\.am)\//, '').replace(/^@/, '');
  v = v.split(/[/?#\s]/)[0];
  return /^[a-z0-9._]{1,30}$/.test(v) ? v : '';
}

/** "https://www.Site.com.br/contato" → "site.com.br" */
export function siteDomain(s?: string | null): string {
  let v = (s ?? '').trim().toLowerCase();
  if (!v) return '';
  v = v.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0].replace(/:\d+$/, '');
  if (/(^|\.)(instagram|facebook|wa|whatsapp|linktr|linkedin)\.(com|me|ee)$/.test(v)) return '';
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : '';
}

/** DDD + 8 últimos dígitos (mesma chave usada no Meta Leads). */
export function phoneKey(s?: string | null): string {
  let d = (s ?? '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  d = d.replace(/^0+/, '');
  return d.length >= 10 && d.length <= 11 ? `${d.slice(0, 2)}${d.slice(-8)}` : '';
}

export interface Prospect {
  nome: string;
  instagram?: string;
  site?: string;
  telefone?: string;
  cidade?: string;
  uf?: string;
  segmento?: string;
  contato?: string;
  motivo?: string;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Valida e limpa o que o Muse mandou. Devolve os válidos e os motivos dos recusados. */
export function cleanProspects(input: unknown): { ok: Prospect[]; rejected: { index: number; reason: string }[] } {
  const list = Array.isArray(input) ? input : [];
  const ok: Prospect[] = [];
  const rejected: { index: number; reason: string }[] = [];
  list.slice(0, MAX_PROSPECTS).forEach((raw, index) => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Row;
    const nome = str(r.nome ?? r.name, 160);
    if (!nome) return rejected.push({ index, reason: 'sem nome' });
    const uf = str(r.uf ?? r.estado, 2).toUpperCase();
    ok.push({
      nome,
      instagram: igHandle(str(r.instagram, 120)) || undefined,
      site: siteDomain(str(r.site ?? r.website, 200)) || undefined,
      telefone: str(r.telefone ?? r.whatsapp ?? r.phone, 40) || undefined,
      cidade: str(r.cidade ?? r.city, 80) || undefined,
      uf: /^[A-Z]{2}$/.test(uf) ? uf : undefined,
      segmento: str(r.segmento ?? r.segment, 80) || undefined,
      contato: str(r.contato, 80) || undefined,
      motivo: str(r.motivo ?? r.observacao, 600) || undefined,
    });
  });
  if (list.length > MAX_PROSPECTS) rejected.push({ index: MAX_PROSPECTS, reason: `limite de ${MAX_PROSPECTS} por chamada` });
  return { ok, rejected };
}

/** Chave de duplicidade da empresa criada pelo Muse (estável para o mesmo prospect). */
export function museDedupeKey(p: Prospect): string {
  if (p.instagram) return `ig:${p.instagram}`;
  if (p.site) return `site:${p.site}`;
  const ph = phoneKey(p.telefone);
  if (ph) return `tel:${ph}`;
  return `muse:${nameKey(p.nome).replace(/ /g, '-')}${p.cidade ? `:${nameKey(p.cidade).replace(/ /g, '-')}` : ''}`;
}

/** A empresa encontrada é a mesma do prospect? (confere depois do filtro aproximado do banco) */
export function sameCompany(p: Prospect, c: Row): string | null {
  if (p.instagram && igHandle(c.instagram) === p.instagram) return 'instagram';
  if (p.site && siteDomain(c.website) === p.site) return 'site';
  const ph = phoneKey(p.telefone);
  if (ph && (phoneKey(c.phone) === ph || phoneKey(c.whatsapp) === ph)) return 'telefone';
  const n = nameKey(p.nome);
  if (n && (nameKey(c.legal_name) === n || nameKey(c.trade_name) === n)) {
    // Mesmo nome em outra cidade não é a mesma empresa.
    if (p.cidade && c.city && !/a identificar/i.test(c.city) && nameKey(c.city) !== nameKey(p.cidade)) return null;
    return 'nome';
  }
  return null;
}

// ---------- chave ----------

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `oxs_${b64}`;
}

export const looksLikeKey = (s: string) => /^oxs_[A-Za-z0-9_-]{40,}$/.test(s);

// ---------- JSON-RPC ----------

export const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
export const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export function toolText(data: unknown, text: string, isError = false) {
  return { content: [{ type: 'text', text }], structuredContent: data, isError };
}

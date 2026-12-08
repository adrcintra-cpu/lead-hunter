-- Conector do Muse (agente pessoal da Meta) com o OxySDR. Só ACRESCENTA tabelas novas.
-- O Muse fala com a função `muse-connector` (MCP) usando uma chave gerada aqui e revogável.
-- Guardamos só o hash da chave; a chave aparece uma única vez, na hora de gerar.
-- O conector não apaga nada e não envia mensagens: cadastra prospects e lê resultados.

create table if not exists connector_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Muse',
  key_hash text not null unique,          -- sha-256 (hex) da chave
  prefix text not null,                   -- começo da chave, só para reconhecer na tela
  scopes text[] not null default '{prospects:write,leads:read,engagement:read,results:read}',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists connector_keys_owner on connector_keys (owner_id, created_at desc);

-- Registro de cada chamada do conector (o que o Muse pediu e o resultado resumido).
create table if not exists connector_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  key_id uuid references connector_keys(id) on delete set null,
  tool text not null,
  ok boolean not null default true,
  summary text,
  created_at timestamptz not null default now()
);
create index if not exists connector_events_owner on connector_events (owner_id, created_at desc);

alter table connector_keys enable row level security;
alter table connector_events enable row level security;

-- Só o admin vê as chaves e o registro; criar/revogar passa pela função (service role).
create policy "admin: ler chaves" on connector_keys for select
  using (owner_id = (select public.current_owner()) and (select public.is_admin()));
create policy "admin: ler registro" on connector_events for select
  using (owner_id = (select public.current_owner()) and (select public.is_admin()));

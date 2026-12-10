-- Muse no Instagram e no LinkedIn. Só ACRESCENTA.
-- 1) Respostas vindas do Instagram passam pelo mesmo fluxo das de WhatsApp/e-mail (classificação, tarefas, cadência).
alter type message_channel add value if not exists 'instagram';

-- 2) Contas sociais da equipe que o Muse opera. NÃO guarda senha: login e senha ficam no cofre do Muse
--    (cada pessoa conecta a própria conta lá). Aqui ficam só a conta, o responsável e os limites diários.
create table if not exists social_accounts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default public.current_owner() references auth.users(id) on delete cascade,
  channel text not null check (channel in ('instagram', 'linkedin')),
  label text not null,                       -- ex.: "LinkedIn do André"
  profile_url text,                          -- perfil público da conta
  responsible text,                          -- quem é a pessoa dona da conta
  daily_comments int not null default 10 check (daily_comments between 0 and 60),
  daily_invites int not null default 10 check (daily_invites between 0 and 40),
  daily_messages int not null default 10 check (daily_messages between 0 and 60),
  active boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists social_accounts_owner on social_accounts (owner_id, channel);
alter table social_accounts enable row level security;
drop policy if exists "equipe: ler contas sociais" on social_accounts;
create policy "equipe: ler contas sociais" on social_accounts for select using (owner_id = (select public.current_owner()));
drop policy if exists "admin: gerir contas sociais" on social_accounts;
create policy "admin: gerir contas sociais" on social_accounts for all
  using (owner_id = (select public.current_owner()) and (select public.is_admin()))
  with check (owner_id = (select public.current_owner()) and (select public.is_admin()));

-- 3) Fila de engajamento: quem fez (Muse ou pessoa) e com qual conta.
alter table engagement_queue add column if not exists done_via text;
alter table engagement_queue add column if not exists account_id uuid references social_accounts(id) on delete set null;

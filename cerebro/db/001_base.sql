-- 001_base.sql — o armazém da memória (Postgres local, espelhando o desenho do Supabase)
-- Roda como superusuário no banco "memoria". A aplicação conecta como "memoria_app" (sem bypass de RLS).
--
-- Correções em relação ao esboço dos diagramas:
--   * tabelas particionadas têm a coluna de partição na PK: primary key (id, ts_inicio)
--   * segmentos ganha "falantes" e "mencoes" (a busca filtra por elas)
--   * segmentos ganha "retencao" (o portão decide depois; a busca já funciona antes)
--   * partições mensais criadas por função própria (sem pg_partman)

create extension if not exists vector;
create extension if not exists unaccent;

-- Configuração de busca textual pt_br = português (snowball) + unaccent
do $$
begin
  if not exists (select 1 from pg_ts_config where cfgname = 'pt_br') then
    create text search configuration pt_br (copy = portuguese);
    alter text search configuration pt_br
      alter mapping for hword, hword_part, word with unaccent, portuguese_stem;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Espelho mínimo do "auth" do Supabase: auth.users + auth.uid()
-- No Supabase, auth.uid() lê o JWT; aqui lê o mesmo setting por transação.
-- ---------------------------------------------------------------------------
create schema if not exists auth;

create table if not exists auth.users (
  id        uuid primary key,
  email     text,
  criado_em timestamptz not null default now()
);

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(
    coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    ), ''
  )::uuid
$$;

-- ---------------------------------------------------------------------------
-- L0 · observações: a evidência imutável (fala transcrita e texto de tela, já redigidos)
-- ---------------------------------------------------------------------------
create table if not exists observacoes (
  id          text        not null,
  user_id     uuid        not null references auth.users,
  ts_inicio   timestamptz not null,
  ts_fim      timestamptz not null,
  canal       text        not null check (canal in ('mic', 'loopback', 'tela')),
  falante     text,
  dispositivo text,
  app         text,
  titulo      text,
  url         text,
  texto       text        not null,
  confianca   real,
  meta        jsonb       not null default '{}',
  filtro_s2   text,                         -- motivo, quando a peneira S2 barrou (a linha fica como evidência)
  redacoes    int         not null default 0,
  recebido_em timestamptz not null default now(),
  primary key (id, ts_inicio)
) partition by range (ts_inicio);

create index if not exists observacoes_user_ts on observacoes (user_id, ts_inicio);

-- Observações que ainda não viraram segmento (fila de trabalho; o L0 em si nunca muda)
create table if not exists obs_pendentes (
  obs_id    text        not null,
  ts_inicio timestamptz not null,
  user_id   uuid        not null,
  primary key (obs_id, ts_inicio)
);
create index if not exists obs_pendentes_user on obs_pendentes (user_id, ts_inicio);

-- ---------------------------------------------------------------------------
-- L2 · episódios: a unidade do portão
-- ---------------------------------------------------------------------------
create table if not exists episodios (
  id            text        primary key,
  user_id       uuid        not null references auth.users,
  ts_inicio     timestamptz not null,
  ts_fim        timestamptz not null,
  ultimo_audio  timestamptz,
  dia_local     date generated always as ((ts_inicio at time zone 'America/Sao_Paulo')::date) stored,
  fechado       boolean     not null default false,
  tem_fala      boolean     not null default false,
  app           text,
  titulo        text,
  categoria     text,
  participantes text[]      not null default '{}',
  assuntos      text[]      not null default '{}',
  entidades     text[]      not null default '{}',
  importancia   int,
  retencao      text        not null default 'pendente'
                check (retencao in ('pendente', 'descartar', 'resumo', 'integral')),
  pii           text[]      not null default '{}',
  portao        jsonb,                      -- saída bruta do portão, para auditoria
  criado_em     timestamptz not null default now()
);
create index if not exists episodios_user_dia on episodios (user_id, dia_local);
create index if not exists episodios_abertos on episodios (user_id) where not fechado;

-- ---------------------------------------------------------------------------
-- L1 · segmentos: cabeçalho de contexto + texto, com FTS e vetor
-- ---------------------------------------------------------------------------
create table if not exists segmentos (
  id               text        not null,
  episodio_id      text        not null references episodios,
  user_id          uuid        not null references auth.users,
  ts_inicio        timestamptz not null,
  ts_fim           timestamptz not null,
  dia_local        date generated always as ((ts_inicio at time zone 'America/Sao_Paulo')::date) stored,
  canal            text        not null check (canal in ('fala', 'tela')),
  falante          text,                     -- falante predominante
  falantes         text[]      not null default '{}',
  mencoes          text[]      not null default '{}',
  app              text,
  titulo           text,
  url              text,
  cabecalho        text        not null,
  texto            text        not null,
  obs_ids          text[]      not null,
  retencao         text        not null default 'pendente'
                   check (retencao in ('pendente', 'descartar', 'resumo', 'integral')),
  busca            tsvector generated always as
                   (to_tsvector('pt_br'::regconfig, cabecalho || ' ' || texto)) stored,
  embedding        halfvec(1024),
  modelo_embedding text,
  dims             int,
  criado_em        timestamptz not null default now(),
  primary key (id, ts_inicio)
) partition by range (ts_inicio);

create index if not exists segmentos_busca     on segmentos using gin (busca);
create index if not exists segmentos_embedding on segmentos using hnsw (embedding halfvec_cosine_ops);
create index if not exists segmentos_ts        on segmentos using brin (ts_inicio);
create index if not exists segmentos_user_dia  on segmentos (user_id, dia_local);
create index if not exists segmentos_episodio  on segmentos (episodio_id);

-- ---------------------------------------------------------------------------
-- Fila de trabalho (no Supabase: pgmq + pg_cron)
-- ---------------------------------------------------------------------------
create table if not exists fila (
  id            bigserial   primary key,
  user_id       uuid        not null,
  tipo          text        not null check (tipo in ('segmentar', 'indexar', 'portao')),
  carga         jsonb       not null default '{}',
  tentativas    int         not null default 0,
  disponivel_em timestamptz not null default now(),
  erro          text,
  criado_em     timestamptz not null default now()
);
create index if not exists fila_disponivel on fila (disponivel_em, id);

-- ---------------------------------------------------------------------------
-- Uso e lacunas (a pergunta em si nunca é guardada, só contagens)
-- ---------------------------------------------------------------------------
create table if not exists memoria_uso (
  id          bigserial   primary key,
  user_id     uuid        not null references auth.users,
  classe      text,
  origem      text,
  injetadas   int         not null default 0,
  citadas     int         not null default 0,
  abertas     int         not null default 0,
  ms          int,
  usd         numeric(10, 5),
  criado_em   timestamptz not null default now()
);

create table if not exists lacuna (
  id        bigserial   primary key,
  user_id   uuid        not null references auth.users,
  motivo    text        not null check (motivo in ('sem_resultado', 'sem_vigencia', 'sem_ligacao', 'sem_evidencia', 'filtro_relaxado')),
  classe    text,
  criado_em timestamptz not null default now()
);

create table if not exists uso_modelo (
  id            bigserial   primary key,
  user_id       uuid        not null references auth.users,
  ficha         text        not null,
  modelo        text        not null,
  input_tokens  int,
  output_tokens int,
  cache_leitura int,
  cache_escrita int,
  usd           numeric(10, 5),
  ms            int,
  criado_em     timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Partições mensais (fronteiras em UTC; o "dia" semântico é dia_local)
-- ---------------------------------------------------------------------------
create or replace function garantir_particao(tabela text, ts timestamptz) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  ini  timestamptz := date_trunc('month', ts at time zone 'UTC') at time zone 'UTC';
  fim  timestamptz := (date_trunc('month', ts at time zone 'UTC') + interval '1 month') at time zone 'UTC';
  nome text        := tabela || '_' || to_char(ts at time zone 'UTC', 'YYYY_MM');
begin
  if tabela not in ('observacoes', 'segmentos') then
    raise exception 'tabela não particionada: %', tabela;
  end if;
  if to_regclass('public.' || nome) is null then
    begin
      execute format('create table %I partition of %I for values from (%L) to (%L)', nome, tabela, ini, fim);
    exception when duplicate_table then
      null; -- outra transação criou ao mesmo tempo
    end;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- RLS por pessoa em toda tabela com dados da pessoa
-- ---------------------------------------------------------------------------
alter table observacoes  enable row level security;
alter table episodios    enable row level security;
alter table segmentos    enable row level security;
alter table memoria_uso  enable row level security;
alter table lacuna       enable row level security;
alter table uso_modelo   enable row level security;

do $$
declare t text;
begin
  foreach t in array array['observacoes', 'episodios', 'segmentos', 'memoria_uso', 'lacuna', 'uso_modelo'] loop
    if not exists (select 1 from pg_policies where tablename = t and policyname = 'dono') then
      execute format(
        'create policy dono on %I using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
    end if;
  end loop;
end $$;

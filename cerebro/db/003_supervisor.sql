-- 003_supervisor.sql — o supervisor: resumo de cada episódio e resumo de um período ("resumo de ontem")
-- resumo_episodio: feito pelo Haiku quando o episódio fecha (fila "resumir"); refeito se o episódio crescer.
-- resumo_periodo: o resumo final (Opus), guardado para não pagar de novo enquanto nada mudar no período.

alter table fila drop constraint if exists fila_tipo_check;
alter table fila add constraint fila_tipo_check check (tipo in ('segmentar', 'indexar', 'portao', 'resumir'));

create table if not exists resumo_episodio (
  episodio_id text        primary key references episodios,
  user_id     uuid        not null references auth.users,
  ep_ts_fim   timestamptz not null,               -- o fim do episódio quando foi resumido
  resumo      text        not null,
  fatos       jsonb       not null default '[]',  -- [{tipo, texto, quem, segmentos[]}]
  modelo      text        not null,
  usd         numeric(10, 5),
  criado_em   timestamptz not null default now()
);

create table if not exists resumo_periodo (
  user_id    uuid        not null references auth.users,
  de         date        not null,
  ate        date        not null,
  foco       text        not null default '',     -- o que a pessoa pediu para destacar ('' = o período todo)
  assinatura text        not null,                -- muda quando muda algum episódio do período
  conteudo   jsonb       not null,
  usd        numeric(10, 5),
  criado_em  timestamptz not null default now(),
  primary key (user_id, de, ate, foco)
);

alter table resumo_episodio enable row level security;
alter table resumo_periodo enable row level security;
do $$
declare t text;
begin
  foreach t in array array['resumo_episodio', 'resumo_periodo'] loop
    if not exists (select 1 from pg_policies where tablename = t and policyname = 'dono') then
      execute format(
        'create policy dono on %I using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
    end if;
  end loop;
end $$;

grant select, insert, update on resumo_episodio, resumo_periodo to memoria_app;

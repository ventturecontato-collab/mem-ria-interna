// Busca híbrida: janela de tempo e pessoa ANTES do significado; texto (FTS pt_br) + vetor, fusão RRF k = 60.
// Correções do esboço do diagrama 04:
//   * cada perna ordena ANTES do limit (order by pos limit 20), senão o top-20 é aleatório
//   * a janela usa os limites do dia em America/Sao_Paulo e inclui o último dia (ate + 1 dia, exclusivo)
//   * falante/menção usam as colunas falantes[] e mencoes[], que existem no esquema
//   * perna do grafo: entra quando o grafo existir, sempre dentro da janela (join com "janela") e sob RLS
import { config } from "./config.ts";
import { vetorSql, type Cliente } from "./db.ts";
import type { Plano } from "./rotear.ts";
import { limitesUtc } from "./tempo.ts";

export type Candidato = {
  id: string;
  episodio_id: string;
  ts_inicio: Date;
  ts_fim: Date;
  dia_local: string;
  canal: "fala" | "tela";
  falante: string | null;
  app: string | null;
  titulo: string | null;
  cabecalho: string;
  texto: string;
  pontos: number;
};

export type ResultadoBusca = { candidatos: Candidato[]; relaxado: boolean; rota: "hibrida" | "linha_do_tempo" };

const COLUNAS = `s.id, s.episodio_id, s.ts_inicio, s.ts_fim, to_char(s.dia_local, 'YYYY-MM-DD') as dia_local,
                 s.canal, s.falante, s.app, s.titulo, s.cabecalho, s.texto`;

const FILTRO = `
     s.user_id = $1
     and s.retencao <> 'descartar'
     and ($2::timestamptz is null or (s.ts_inicio >= $2 and s.ts_inicio < $3))
     and ($4::text[] is null or exists (
           select 1 from unnest($4::text[]) e
            where ($5 in ('falante', 'falante_ou_mencao') and exists (
                     select 1 from unnest(s.falantes) f
                      where unaccent(lower(f)) = unaccent(lower(e)) or unaccent(lower(f)) like unaccent(lower(e)) || ' %'))
               or ($5 in ('mencao', 'falante_ou_mencao') and exists (
                     select 1 from unnest(s.mencoes) m
                      where unaccent(lower(m)) = unaccent(lower(e)) or unaccent(lower(m)) like '%' || unaccent(lower(e)) || '%'))))`;

const SQL_HIBRIDA = `
with
janela as (
  select s.id, s.ts_inicio, s.busca, s.embedding
    from segmentos s
   where ${FILTRO}
),
q as (select websearch_to_tsquery('pt_br', $6) as q),
texto as (
  select j.id, row_number() over (order by ts_rank_cd(j.busca, q.q) desc, j.ts_inicio) as pos
    from janela j, q
   where $6 <> '' and j.busca @@ q.q
   order by pos
   limit $8
),
vetor as (
  select j.id, row_number() over (order by j.embedding <=> $7::halfvec, j.ts_inicio) as pos
    from janela j
   where $7::halfvec is not null and j.embedding is not null
   order by pos
   limit $8
),
fusao as (
  select id, sum(peso / ($9 + pos)) as pontos
    from (select id, pos, 1.0 as peso from texto
          union all
          select id, pos, 1.0 as peso from vetor) f
   group by id
)
select ${COLUNAS}, f.pontos::float8 as pontos
  from fusao f
  join segmentos s on s.id = f.id and s.user_id = $1
 order by f.pontos desc, s.ts_inicio
 limit $10`;

// rota "dia"/"temas" e plano sem termos: a linha do tempo da janela, pelos episódios mais importantes
const SQL_LINHA_DO_TEMPO = `
select ${COLUNAS}, coalesce(e.importancia, 5)::float8 as pontos
  from segmentos s
  join episodios e on e.id = s.episodio_id
 where ${FILTRO}
 order by coalesce(e.importancia, 5) desc, s.ts_inicio
 limit $6`;

/** Termos em sintaxe websearch: "orçamento or budget or verba"; frases com espaço vão entre aspas. */
export function consultaTexto(termos: string[]): string {
  return termos
    .map((t) => t.replace(/["']/g, "").trim())
    .filter(Boolean)
    .map((t) => (t.includes(" ") ? `"${t}"` : t))
    .join(" or ");
}

export async function buscar(
  c: Cliente,
  userId: string,
  plano: Plano,
  embedding: number[] | null,
): Promise<ResultadoBusca> {
  const lim = plano.janela ? limitesUtc(plano.janela) : null;
  const entidades = plano.entidades.length && plano.papel !== "nenhum" ? plano.entidades : null;
  const termos = consultaTexto(plano.termos);
  const vetor = embedding ? vetorSql(embedding) : null;

  const rodar = async (ents: string[] | null): Promise<ResultadoBusca> => {
    const base = [userId, lim?.ini ?? null, lim?.fim ?? null, ents, plano.papel];
    const usarLinha = plano.classe === "dia" || plano.classe === "temas" || (!termos && !vetor);
    if (!usarLinha) {
      const r = await c.query(SQL_HIBRIDA, [
        ...base, termos, vetor, config.porPerna, config.rrfK, config.candidatos,
      ]);
      if (r.rows.length) return { candidatos: r.rows, relaxado: false, rota: "hibrida" };
    }
    // sem termos, ou a híbrida não achou nada: a linha do tempo dentro dos mesmos filtros
    if (plano.janela || ents) {
      const r = await c.query(SQL_LINHA_DO_TEMPO, [...base, config.candidatos]);
      return { candidatos: r.rows, relaxado: false, rota: "linha_do_tempo" };
    }
    return { candidatos: [], relaxado: false, rota: "hibrida" };
  };

  let res = await rodar(entidades);
  if (!res.candidatos.length && entidades) {
    res = { ...(await rodar(null)), relaxado: true };
  }
  return res;
}

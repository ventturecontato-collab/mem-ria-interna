// Painel (dashboard): números de um dia ou de uma semana, somados no banco local.
//   quem falou e por quanto tempo · fala por hora (dia) ou por dia (semana) · apps na tela · assuntos
// Tempo de fala = duração do trecho × fração com voz (vad_ratio): um trecho de 10 s com 40% de voz conta 4 s.
import { comUsuario } from "./db.ts";

const FUSO = "America/Sao_Paulo";
const DIA = /^\d{4}-\d{2}-\d{2}$/;

export type Painel = {
  de: string;
  ate: string;
  unidade: "hora" | "dia";
  falantes: { nome: string; segundos: number }[];
  serie: { rotulo: string; segundos: number }[];
  apps: { app: string; minutos: number }[];
  assuntos: { assunto: string; vezes: number }[];
  conversas: { total: number; presenciais: number; segundos: number };
};

export function periodoValido(de: string, ate: string): string | null {
  if (!DIA.test(de) || !DIA.test(ate)) return "período inválido";
  const dias = (Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000;
  if (Number.isNaN(dias) || dias < 0) return "período inválido";
  if (dias > 31) return "período longo demais (máximo 31 dias)";
  return null;
}

export async function painel(userId: string, de: string, ate: string): Promise<Painel> {
  const unidade = de === ate ? "hora" : "dia";
  // limites em horário local; filtrar por ts_inicio deixa o Postgres pular as partições de fora
  const faixa = `ts_inicio >= ($1::date::timestamp at time zone '${FUSO}')
             and ts_inicio <  (($2::date + 1)::timestamp at time zone '${FUSO}')`;
  const fala = `extract(epoch from ts_fim - ts_inicio) * least(greatest(coalesce((meta->>'vad_ratio')::float, 1), 0), 1)`;
  return comUsuario(userId, async (c) => {
    const falantes = (
      await c.query(
        `select coalesce(falante, 'outra pessoa') as nome, round(sum(${fala}))::int as segundos
           from observacoes
          where canal in ('mic', 'loopback') and ${faixa}
          group by 1 having sum(${fala}) >= 1
          order by 2 desc`,
        [de, ate],
      )
    ).rows;

    const balde = unidade === "hora"
      ? `extract(hour from ts_inicio at time zone '${FUSO}')::int`
      : `((ts_inicio at time zone '${FUSO}')::date - $1::date)::int`;
    const porBalde = new Map<number, number>(
      (
        await c.query(
          `select ${balde} as b, round(sum(${fala}))::int as s
             from observacoes where canal in ('mic', 'loopback') and ${faixa} group by 1`,
          [de, ate],
        )
      ).rows.map((r) => [Number(r.b), Number(r.s)]),
    );
    const total = unidade === "hora" ? 24 : Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000) + 1;
    const serie = Array.from({ length: total }, (_, i) => {
      const rotulo = unidade === "hora" ? String(i).padStart(2, "0") : new Date(Date.parse(`${de}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
      return { rotulo, segundos: porBalde.get(i) ?? 0 };
    });

    // tempo de tela por app: minutos em que houve registro de tela daquele app
    const apps = (
      await c.query(
        `select app, count(distinct date_trunc('minute', ts_inicio))::int as minutos
           from observacoes
          where canal = 'tela' and app is not null and ${faixa}
          group by 1 order by 2 desc limit 8`,
        [de, ate],
      )
    ).rows;

    const assuntos = (
      await c.query(
        `select a as assunto, count(*)::int as vezes
           from episodios, unnest(assuntos) a
          where dia_local between $1::date and $2::date and retencao <> 'descartar'
          group by 1 order by 2 desc, 1 limit 10`,
        [de, ate],
      )
    ).rows;

    const conv = (
      await c.query(
        `select count(*)::int as total,
                count(*) filter (where app = 'Presencial')::int as presenciais,
                coalesce(round(sum(extract(epoch from ts_fim - ts_inicio))), 0)::int as segundos
           from episodios
          where dia_local between $1::date and $2::date and retencao <> 'descartar'`,
        [de, ate],
      )
    ).rows[0];

    return { de, ate, unidade, falantes, serie, apps, assuntos, conversas: conv };
  });
}

// ---------------------------------------------------------------- agenda: o mês inteiro, um resumo por dia
export type DiaAgenda = { dia: string; episodios: number; fala: number; resumo: boolean };

/** Dias do mês (AAAA-MM) com algo gravado: nº de conversas, segundos de fala e se já existe resumo do dia. */
export async function agendaDoMes(userId: string, mes: string): Promise<DiaAgenda[]> {
  const de = `${mes}-01`;
  const fala = `extract(epoch from ts_fim - ts_inicio) * least(greatest(coalesce((meta->>'vad_ratio')::float, 1), 0), 1)`;
  return comUsuario(userId, async (c) => {
    const dias = new Map<string, DiaAgenda>();
    const pegar = (dia: string) => {
      let d = dias.get(dia);
      if (!d) dias.set(dia, (d = { dia, episodios: 0, fala: 0, resumo: false }));
      return d;
    };
    for (const r of (await c.query(
      `select to_char(dia_local, 'YYYY-MM-DD') as dia, count(*)::int as n from episodios
        where dia_local >= $1::date and dia_local < ($1::date + interval '1 month') and retencao <> 'descartar' group by 1`,
      [de],
    )).rows) pegar(r.dia).episodios = r.n;
    for (const r of (await c.query(
      `select to_char((ts_inicio at time zone '${FUSO}')::date, 'YYYY-MM-DD') as dia, round(sum(${fala}))::int as s
         from observacoes
        where canal in ('mic', 'loopback')
          and ts_inicio >= ($1::date::timestamp at time zone '${FUSO}')
          and ts_inicio <  (($1::date + interval '1 month')::timestamp at time zone '${FUSO}')
        group by 1`,
      [de],
    )).rows) pegar(r.dia).fala = r.s;
    for (const r of (await c.query(
      `select to_char(de, 'YYYY-MM-DD') as dia from resumo_periodo
        where de = ate and foco = '' and de >= $1::date and de < ($1::date + interval '1 month')`,
      [de],
    )).rows) pegar(r.dia).resumo = true;
    return [...dias.values()].sort((a, b) => a.dia.localeCompare(b.dia));
  });
}

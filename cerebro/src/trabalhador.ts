// O trabalhador da fila (no Supabase: pgmq + pg_cron). Pega um trabalho por vez com
// "for update skip locked", reagenda em caso de erro (até 5 tentativas) e apaga quando termina.
import { config } from "./config.ts";
import { comUsuario, enfileirar, pool, vetorSql } from "./db.ts";
import { rodarPortao } from "./portao.ts";
import { segmentar } from "./segmentar.ts";
import { resumirEpisodio } from "./supervisor.ts";
import { embutirDocumentos, modelosBaixados } from "./vetores.ts";

type Trabalho = { id: number; user_id: string; tipo: "segmentar" | "indexar" | "portao" | "resumir"; carga: Record<string, unknown>; tentativas: number };

async function pegarTrabalho(): Promise<Trabalho | null> {
  const r = await pool.query(
    `update fila set tentativas = tentativas + 1, disponivel_em = now() + interval '2 minutes'
      where id = (select id from fila where disponivel_em <= now() order by id for update skip locked limit 1)
      returning id, user_id, tipo, carga, tentativas`,
  );
  return r.rows[0] ?? null;
}

/** Gera os vetores dos segmentos no próprio PC (BGE-M3). O cabeçalho dá o contexto: dia, app, título, pessoas. */
export async function indexar(userId: string, ids: string[]): Promise<number> {
  if (!ids.length || !modelosBaixados()) return 0;
  return comUsuario(userId, async (c) => {
    const segs = (
      await c.query(
        `select id, cabecalho, texto from segmentos
          where id = any($1::text[]) and embedding is null order by ts_inicio`,
        [ids],
      )
    ).rows as { id: string; cabecalho: string; texto: string }[];
    const vetores = await embutirDocumentos(segs.map((s) => `${s.cabecalho}\n${s.texto}`));
    for (const [i, s] of segs.entries()) {
      await c.query(
        "update segmentos set embedding = $2::halfvec, modelo_embedding = $3, dims = $4 where id = $1",
        [s.id, vetorSql(vetores[i]!), config.modeloEmbedding, config.dimsEmbedding],
      );
    }
    return segs.length;
  });
}

export async function executar(t: Trabalho, agora = new Date()): Promise<void> {
  if (t.tipo === "segmentar") {
    const r = await segmentar(t.user_id, agora);
    if (r.segmentosNovos.length || r.episodiosFechados.length) {
      console.log(`[segmentar] +${r.segmentosNovos.length} segmentos, ${r.episodiosFechados.length} episódio(s) fechado(s)`);
    }
  } else if (t.tipo === "indexar") {
    const n = await indexar(t.user_id, (t.carga.segmentos as string[]) ?? []);
    if (n) console.log(`[indexar] ${n} embeddings`);
  } else if (t.tipo === "portao") {
    const s = await rodarPortao(t.user_id, t.carga.episodio as string);
    if (s) console.log(`[portao] ${t.carga.episodio}: ${s.categoria}, importância ${s.importancia}`);
    // o supervisor anota o episódio que ficou (quem foi descartado não entra em resumo nenhum)
    if (s?.relevante) await comUsuario(t.user_id, (c) => enfileirar(c, t.user_id, "resumir", { episodio: t.carga.episodio }));
  } else if (t.tipo === "resumir") {
    const usd = await resumirEpisodio(t.user_id, t.carga.episodio as string);
    if (usd != null) console.log(`[supervisor] episódio ${t.carga.episodio} anotado (US$ ${usd.toFixed(4)})`);
  }
}

/** Processa até a fila esvaziar (usado por scripts e testes). */
export async function drenarFila(agora = new Date()): Promise<number> {
  let n = 0;
  for (;;) {
    const t = await pegarTrabalho();
    if (!t) return n;
    await processar(t, agora);
    n++;
  }
}

async function processar(t: Trabalho, agora?: Date): Promise<void> {
  try {
    await executar(t, agora);
    await pool.query("delete from fila where id = $1", [t.id]);
  } catch (e) {
    const msg = (e as Error).message;
    console.error(`[fila] ${t.tipo} #${t.id} falhou (tentativa ${t.tentativas}): ${msg}`);
    if (t.tentativas >= 5) {
      await pool.query("update fila set erro = $2, disponivel_em = 'infinity' where id = $1", [t.id, msg]);
    } else {
      await pool.query(
        "update fila set erro = $2, disponivel_em = now() + make_interval(secs => $3) where id = $1",
        [t.id, msg, 15 * 2 ** t.tentativas],
      );
    }
  }
}

/** Laço contínuo: a cada 2 s pega trabalho; a cada 30 s reagenda a segmentação de quem tem algo aberto. */
export function iniciarTrabalhador(): () => void {
  let parar = false;
  let ultimoAgendamento = 0;
  const laco = async () => {
    while (!parar) {
      try {
        if (Date.now() - ultimoAgendamento > 30_000) {
          ultimoAgendamento = Date.now();
          // obs_pendentes não tem RLS; episódios abertos só se veem "como a pessoa"
          const pessoas = new Set<string>([config.usuarioId]);
          for (const p of (await pool.query("select distinct user_id from obs_pendentes")).rows) pessoas.add(p.user_id);
          for (const userId of pessoas) {
            await comUsuario(userId, async (c) => {
              const r = await c.query(
                `select exists (select 1 from obs_pendentes where user_id = $1)
                     or exists (select 1 from episodios where not fechado) as ha`,
                [userId],
              );
              if (r.rows[0].ha) await enfileirar(c, userId, "segmentar");
            });
          }
        }
        const t = await pegarTrabalho();
        if (t) await processar(t);
        else await new Promise((r) => setTimeout(r, 2000));
      } catch (e) {
        console.error(`[trabalhador] ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };
  void laco();
  return () => {
    parar = true;
  };
}

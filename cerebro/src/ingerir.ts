// "Edge Function ingerir": recebe observações do PC (fala já transcrita e texto de tela),
// redige, aplica a S2, grava o L0 imutável e enfileira a segmentação.
import * as z from "zod";
import { comUsuario, enfileirar } from "./db.ts";
import { ulid } from "./ids.ts";
import { peneiraS2 } from "./peneira.ts";
import { redigir } from "./redigir.ts";

/** Texto de metadado longo demais (título de aba enorme, URL gigante) é cortado, não recusado: o registro não se perde. */
export const cortado = (max: number) => z.string().transform((s) => (s.length > max ? `${s.slice(0, max - 1)}…` : s));

export const ObservacaoEntrada = z.object({
  id: z.string().min(10).max(64).optional(), // o PC manda um id para a reentrega ser idempotente
  canal: z.enum(["mic", "loopback", "tela"]),
  ts_inicio: z.iso.datetime({ offset: true }),
  ts_fim: z.iso.datetime({ offset: true }),
  falante: cortado(120).nullish(),
  dispositivo: cortado(200).nullish(),
  app: cortado(200).nullish(),
  titulo: cortado(500).nullish(),
  url: cortado(2000).nullish(),
  texto: z.string().max(100_000),
  confianca: z.number().min(0).max(1).nullish(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type ObservacaoEntrada = z.infer<typeof ObservacaoEntrada>;

export const LoteEntrada = z.object({ observacoes: z.array(ObservacaoEntrada).min(1).max(2000) });

export type ResultadoIngestao = { recebidas: number; gravadas: number; filtradas: number; redacoes: number };

export async function ingerir(userId: string, observacoes: ObservacaoEntrada[]): Promise<ResultadoIngestao> {
  return comUsuario(userId, async (c) => {
    const meses = new Set<string>();
    for (const o of observacoes) meses.add(new Date(o.ts_inicio).toISOString().slice(0, 7));
    for (const m of meses) await c.query("select garantir_particao('observacoes', $1)", [`${m}-15T00:00:00Z`]);

    let gravadas = 0;
    let filtradas = 0;
    let redacoes = 0;
    for (const o of observacoes) {
      const ini = new Date(o.ts_inicio);
      const fim = new Date(o.ts_fim);
      if (fim < ini) throw new Error(`ts_fim antes de ts_inicio (${o.ts_inicio})`);
      const texto = redigir(o.texto);
      const titulo = redigir(o.titulo);
      const url = redigir(o.url);
      redacoes += texto.total + titulo.total + url.total;
      const falante = o.falante?.trim() || (o.canal === "mic" ? "Eu" : o.canal === "loopback" ? "os outros" : null);
      const filtro = peneiraS2({ canal: o.canal, texto: texto.texto, confianca: o.confianca });
      const id = o.id ?? ulid(ini);

      const { rowCount } = await c.query(
        `insert into observacoes
           (id, user_id, ts_inicio, ts_fim, canal, falante, dispositivo, app, titulo, url, texto, confianca, meta, filtro_s2, redacoes)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         on conflict (id, ts_inicio) do nothing`,
        [
          id, userId, ini, fim, o.canal, falante, o.dispositivo ?? null, o.app ?? null,
          titulo.texto || null, url.texto || null, texto.texto, o.confianca ?? null,
          JSON.stringify(o.meta ?? {}), filtro, texto.total + titulo.total + url.total,
        ],
      );
      if (!rowCount) continue; // reentrega: já estava gravada
      gravadas++;
      if (filtro) {
        filtradas++;
        continue;
      }
      await c.query("insert into obs_pendentes (obs_id, ts_inicio, user_id) values ($1, $2, $3) on conflict do nothing", [
        id, ini, userId,
      ]);
    }
    if (gravadas > filtradas) await enfileirar(c, userId, "segmentar");
    return { recebidas: observacoes.length, gravadas, filtradas, redacoes };
  });
}

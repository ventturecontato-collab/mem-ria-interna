// S3 · portão por episódio: ficha captura.filtrar (Haiku 5.5, esforço low, saída estruturada).
// Correção do desenho: a retenção é derivada da importância por regra fixa no código
// (não relevante → descartar · importância ≥ 4 → integral · 1–3 → resumo). A sugestão do modelo fica
// guardada em "portao" para auditoria. "Descartar" não apaga nada: o episódio sai da busca.
import * as z from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { claude, cartao, MOLDURA, registrarUso } from "./claude.ts";
import { config } from "./config.ts";
import { comUsuario } from "./db.ts";
import { dataLocal, diaCurto, horaLocal, semAcento } from "./tempo.ts";

export const SaidaPortao = z.object({
  relevante: z.boolean(),
  categoria: z.enum(["reuniao", "chamada", "trabalho", "estudo", "midia", "ambiente"]),
  participantes: z.array(z.string()),
  assuntos: z.array(z.string()),
  entidades: z.array(z.string()),
  importancia: z.number().int(),
  retencao: z.enum(["descartar", "resumo", "integral"]),
  pii: z.array(z.string()),
});
export type SaidaPortao = z.infer<typeof SaidaPortao>;

const SISTEMA = `Você é o portão da memória de uma pessoa (ficha captura.filtrar).
Lê um episódio (transcrição com falantes e/ou texto de tela, já redigido) e diz se vale lembrar,
de que categoria, com quem, sobre o quê, com que importância (1–10) e com que retenção.
Não resume, não extrai fatos e não decide nada além disso.

Importância (molde do Generative Agents): 1 = trivial (barulho, conversa vazia, música);
3 = rotina sem consequência; 5 = trabalho útil de lembrar; 7 = decisão, prazo, valor, compromisso;
9–10 = marco raro.
Categorias: reuniao (várias pessoas, com pauta) · chamada (ligação/videochamada curta) · trabalho
(tela de trabalho) · estudo (ler/assistir para aprender) · midia (vídeo, música, podcast) · ambiente (resto).
Participantes: "Eu" é a dona da memória; use os nomes como aparecem. "os outros" = o outro lado de uma chamada;
"outra pessoa" = alguém presente numa conversa presencial (app "Presencial"), reconhecido como não sendo a dona.
Entidades: pessoas, projetos, organizações e assuntos nomeados no episódio, como escritos.
pii: tipos de dado sensível que ainda aparecem no texto (ex.: "saude", "documento"); [] se nenhum.

${MOLDURA}`;

export function retencaoPorRegra(s: Pick<SaidaPortao, "relevante" | "importancia">): "descartar" | "resumo" | "integral" {
  if (!s.relevante) return "descartar";
  return s.importancia >= 4 ? "integral" : "resumo";
}

export async function rodarPortao(userId: string, episodioId: string): Promise<SaidaPortao | null> {
  const cli = claude();
  if (!cli) {
    console.warn(`[portao] sem credenciais da Claude: episódio ${episodioId} fica com retenção "pendente"`);
    return null;
  }
  return comUsuario(userId, async (c) => {
    const ep = (await c.query("select * from episodios where id = $1", [episodioId])).rows[0];
    if (!ep || ep.retencao !== "pendente") return null;
    const segs = (
      await c.query("select id, cabecalho, texto from segmentos where episodio_id = $1 order by ts_inicio", [episodioId])
    ).rows;
    if (!segs.length) return null;

    const dia = dataLocal(ep.ts_inicio);
    const pedido =
      `Episódio de ${dia} (${diaCurto(dia)}), ${horaLocal(ep.ts_inicio)}–${horaLocal(ep.ts_fim)}, ` +
      `app ${ep.app ?? "?"}${ep.titulo ? `, "${ep.titulo}"` : ""}. Participantes vistos: ${(ep.participantes ?? []).join(", ") || "Eu"}.\n\n` +
      segs.map((s) => cartao(s.id, s.cabecalho, s.texto)).join("\n\n");

    const t0 = Date.now();
    const r = await cli.messages.parse({
      model: config.modeloPortao,
      max_tokens: 2000,
      system: [{ type: "text", text: SISTEMA, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "low", format: zodOutputFormat(SaidaPortao) },
      messages: [{ role: "user", content: pedido }],
    });
    await registrarUso(c, userId, "captura.filtrar", config.modeloPortao, r.usage, Date.now() - t0);
    if (r.stop_reason === "refusal" || !r.parsed_output) {
      console.warn(`[portao] sem saída válida para ${episodioId} (stop_reason=${r.stop_reason})`);
      return null;
    }
    const s = r.parsed_output;
    s.importancia = Math.min(10, Math.max(1, s.importancia));
    const retencao = retencaoPorRegra(s);
    const participantes = [...new Set([...(ep.participantes ?? []), ...s.participantes])];

    await c.query(
      `update episodios set categoria = $2, participantes = $3, assuntos = $4, entidades = $5,
              importancia = $6, retencao = $7, pii = $8, portao = $9
        where id = $1`,
      [episodioId, s.categoria, participantes, s.assuntos, s.entidades, s.importancia, retencao, s.pii, JSON.stringify(s)],
    );
    // menções: entidades do portão que aparecem literalmente em cada segmento
    for (const seg of segs) {
      const t = semAcento(`${seg.cabecalho}\n${seg.texto}`);
      const achadas = s.entidades.filter((e) => e.length > 1 && t.includes(semAcento(e)));
      await c.query(
        `update segmentos set retencao = $2,
                mencoes = (select array(select distinct unnest(mencoes || $3::text[])))
          where id = $1`,
        [seg.id, retencao, achadas],
      );
    }
    return s;
  });
}

// memoria.perguntar · plano (Haiku) → janela → busca híbrida → rerank → Opus 5.5 só com evidências.
// Regras: cada frase termina com [seg:id hh:mm · app · falante] montado pelo CÓDIGO a partir do banco;
// id fora das evidências é descartado; frase sem citação válida cai; sem evidência → "a memória não registra isso".
// A pergunta nunca é guardada: só contagens em memoria_uso e lacuna.
import * as z from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { buscar, type Candidato } from "./busca.ts";
import { cartao, claude, MOLDURA, registrarUso } from "./claude.ts";
import { config } from "./config.ts";
import { comUsuario, type Cliente } from "./db.ts";
import { planoPelaRegra, rotear, type Plano } from "./rotear.ts";
import { dataBr, dataLocal, DIAS, diaDaSemana, horaLocal, semAcento } from "./tempo.ts";
import { pedidoDeResumo, resumirPeriodo } from "./supervisor.ts";
import { embutirConsulta, reranquear } from "./vetores.ts";

export const SEM_REGISTRO = "A memória não registra isso.";

const SaidaResposta = z.object({
  sem_evidencia: z.boolean(),
  frases: z.array(z.object({ texto: z.string(), citacoes: z.array(z.string()) })),
});
type SaidaResposta = z.infer<typeof SaidaResposta>;

const SISTEMA = `Você responde perguntas sobre a memória de uma pessoa ("Eu"), em português do Brasil,
usando SOMENTE as evidências fornecidas (trechos de fala transcrita e texto de tela, com data, hora, app e falante).

Regras:
- Cada frase da resposta precisa citar, em "citacoes", os ids das evidências que a sustentam (ex.: "01KDQ7…-1432").
  Não escreva os ids nem colchetes no texto: o sistema acrescenta a citação.
- Diga quando (data dd/mm e hora), onde (app) e quem, como as evidências mostram.
  Falantes: "Eu" é a pessoa; "os outros" é o outro lado de uma chamada; "outra pessoa" é alguém presente numa
  conversa presencial (app "Presencial") cuja identidade a gravação não sabe. Não dê nome a "outra pessoa" a não ser
  que o próprio trecho mostre quem é.
- Quando alguém disse algo relevante, cite a fala literal entre aspas, copiada do trecho.
- Se houver mudança ao longo do tempo (um valor ou prazo atualizado), conte em ordem e deixe claro o que vale por último.
- Não complete com o que "deve ter sido", não generalize, não invente números ou contagens.
- Se as evidências não respondem à pergunta, devolva sem_evidencia = true e frases = [].
- A interpretação da janela de tempo já é mostrada à pessoa: não repita.

${MOLDURA}`;

export type Evidencia = {
  id: string;
  dia: string;
  hora: string;
  app: string | null;
  falante: string | null;
  canal: "fala" | "tela";
  cabecalho: string;
  texto: string;
};

export type Resposta = {
  texto: string;
  frases: { texto: string; citacoes: Evidencia[] }[];
  semEvidencia: boolean;
  plano: Plano;
  buscouPor: string;
  evidencias: Evidencia[];
  rota: string;
  relaxado: boolean;
  usd: number;
  ms: number;
};

export function rotuloCitacao(e: Evidencia): string {
  const quem = e.canal === "tela" ? "tela" : (e.falante ?? "?");
  return `[seg:${e.id} ${dataBr(e.dia)} ${e.hora} · ${e.app ?? "?"} · ${quem}]`;
}

export function descreverPlano(p: Plano): string {
  const partes = [`classe ${p.classe}`];
  partes.push(p.janela ? `janela ${p.janela.interpretacao}` : "sem janela de tempo");
  if (p.entidades.length) partes.push(`entidades ${p.entidades.join(", ")} (${p.papel})`);
  if (p.termos.length) partes.push(`termos ${p.termos.join(" | ")}`);
  partes.push(p.origem === "regra" ? "plano pela regra" : "plano pelo modelo");
  return `Busquei por: ${partes.join(" · ")}`;
}

/** citadasEm: confere as citações contra as evidências enviadas e derruba o que não se sustenta. */
export function conferirCitacoes(
  saida: SaidaResposta,
  evidencias: Evidencia[],
): { frases: { texto: string; citacoes: Evidencia[] }[]; descartadas: number } {
  const porId = new Map(evidencias.map((e) => [e.id, e]));
  let descartadas = 0;
  const frases = [];
  for (const f of saida.frases) {
    const texto = f.texto.replace(/\[seg:[^\]]*\]/g, "").trim();
    const validas = [...new Set(f.citacoes)].map((id) => porId.get(id.trim())).filter((e): e is Evidencia => !!e);
    if (!texto || !validas.length) {
      descartadas++;
      continue;
    }
    frases.push({ texto, citacoes: validas });
  }
  return { frases, descartadas };
}

function paraEvidencia(c: Candidato): Evidencia {
  return {
    id: c.id,
    dia: c.dia_local,
    hora: horaLocal(c.ts_inicio),
    app: c.app,
    falante: c.falante,
    canal: c.canal,
    cabecalho: c.cabecalho,
    texto: c.texto,
  };
}

async function registrarConsulta(
  c: Cliente, userId: string, plano: Plano, injetadas: number, citadas: number, ms: number, usd: number,
  lacunas: string[],
): Promise<void> {
  await c.query(
    "insert into memoria_uso (user_id, classe, origem, injetadas, citadas, ms, usd) values ($1, $2, $3, $4, $5, $6, $7)",
    [userId, plano.classe, plano.origem, injetadas, citadas, ms, usd],
  );
  for (const motivo of lacunas) {
    await c.query("insert into lacuna (user_id, motivo, classe) values ($1, $2, $3)", [userId, motivo, plano.classe]);
  }
}

export type OpcoesPergunta = { agora?: Date; semModelo?: boolean };

/** Só a recuperação (plano + busca + rerank), sem o Opus: é o que a régua mede. */
export async function recuperar(
  c: Cliente, userId: string, pergunta: string, agora: Date, semModelo = false,
): Promise<{ plano: Plano; evidencias: Evidencia[]; rota: string; relaxado: boolean }> {
  const plano = semModelo
    ? planoPelaRegra(pergunta, agora)
    : await rotear(c, userId, pergunta, agora);
  const emb = semModelo ? null : await embutirConsulta(pergunta).catch(() => null);
  const res = await buscar(c, userId, plano, emb);
  let candidatos = res.candidatos;
  if (!semModelo && candidatos.length > config.evidencias) {
    const ordem = await reranquear(
      pergunta, candidatos.map((x) => `${x.cabecalho}\n${x.texto}`), config.evidencias,
    ).catch(() => null);
    if (ordem) candidatos = ordem.map((i) => candidatos[i]!).filter(Boolean);
  }
  const evidencias = candidatos.slice(0, config.evidencias).map(paraEvidencia);
  return { plano, evidencias, rota: res.rota, relaxado: res.relaxado };
}

export async function perguntar(userId: string, pergunta: string, op: OpcoesPergunta = {}): Promise<Resposta> {
  const agora = op.agora ?? new Date();
  const t0 = Date.now();
  // "resumo de ontem", "como foi minha semana?": quem responde é o supervisor, com o período inteiro
  const pedido = op.semModelo ? null : pedidoDeResumo(pergunta, agora);
  if (pedido) {
    const r = await resumirPeriodo(userId, pedido, agora);
    const plano: Plano = {
      classe: pedido.janela.de === pedido.janela.ate ? "dia" : "temas", janela: pedido.janela, entidades: [],
      papel: "nenhum", termos: pedido.foco ? [pedido.foco] : [], arestas: [], saltos: 0, origem: "regra", origemJanela: "regra",
    };
    await comUsuario(userId, (c) =>
      registrarConsulta(c, userId, plano, r.episodios, r.citacoes.length, r.ms, r.usd, r.semRegistro ? ["sem_resultado"] : []));
    const evidencias: Evidencia[] = r.evidencias;
    return {
      texto: r.texto,
      frases: [],
      semEvidencia: r.semRegistro,
      plano,
      buscouPor: `resumo do supervisor · ${pedido.janela.interpretacao} · ${r.episodios} episódio(s)` +
        (pedido.foco ? ` · foco: ${pedido.foco}` : "") + (r.guardado ? " · resumo já pronto (sem custo novo)" : ""),
      evidencias,
      rota: "supervisor",
      relaxado: false,
      usd: r.usd,
      ms: r.ms,
    };
  }
  return comUsuario(userId, async (c) => {
    const { plano, evidencias, rota, relaxado } = await recuperar(c, userId, pergunta, agora, op.semModelo);
    const buscouPor = descreverPlano(plano);
    const lacunas: string[] = relaxado ? ["filtro_relaxado"] : [];
    const base = { plano, buscouPor, evidencias, rota, relaxado };

    const prefixo = plano.janela ? `Considerando ${plano.janela.interpretacao}: ` : "";
    if (!evidencias.length) {
      lacunas.push("sem_resultado");
      const ms = Date.now() - t0;
      await registrarConsulta(c, userId, plano, 0, 0, ms, 0, lacunas);
      return { ...base, texto: `${prefixo}${SEM_REGISTRO}`, frases: [], semEvidencia: true, usd: 0, ms };
    }

    const cli = claude();
    if (!cli || op.semModelo) {
      // sem modelo: devolve as evidências encontradas, sem narrar
      const ms = Date.now() - t0;
      await registrarConsulta(c, userId, plano, evidencias.length, 0, ms, 0, lacunas);
      // a linha do trecho que contém um termo do assunto; senão, uma que cite a pessoa; senão, a primeira
      const linhaRelevante = (e: Evidencia) => {
        const linhas = e.texto.split("\n");
        const com = (lista: string[]) => linhas.find((l) => lista.some((t) => semAcento(l).includes(semAcento(t))));
        return com(plano.termos) ?? com(plano.entidades) ?? linhas[0];
      };
      const lista = evidencias.map((e) => `• ${linhaRelevante(e)} ${rotuloCitacao(e)}`).join("\n");
      return {
        ...base,
        texto: `${prefixo}(sem credenciais da Claude: trechos encontrados, sem resposta narrada)\n${lista}`,
        frases: [], semEvidencia: false, usd: 0, ms,
      };
    }

    const cronologicas = [...evidencias].sort((a, b) => (a.dia + a.hora).localeCompare(b.dia + b.hora));
    const hoje = dataLocal(agora);
    const pedido =
      `Hoje é ${DIAS[diaDaSemana(hoje)]}, ${dataBr(hoje)}/${hoje.slice(0, 4)}.\n` +
      (plano.janela ? `Janela da pergunta: ${plano.janela.interpretacao} (${plano.janela.de} a ${plano.janela.ate}).\n` : "") +
      `Evidências (${cronologicas.length}, em ordem cronológica):\n\n` +
      cronologicas.map((e) => cartao(e.id, e.cabecalho, e.texto)).join("\n\n") +
      `\n\nPergunta: ${pergunta}`;

    const t1 = Date.now();
    const r = await cli.messages.parse({
      model: config.modeloPerguntar,
      max_tokens: 4000,
      system: [{ type: "text", text: SISTEMA, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "medium", format: zodOutputFormat(SaidaResposta) },
      messages: [{ role: "user", content: pedido }],
    });
    const usd = await registrarUso(c, userId, "memoria.perguntar", config.modeloPerguntar, r.usage, Date.now() - t1);

    const saida: SaidaResposta =
      r.stop_reason === "refusal" || !r.parsed_output ? { sem_evidencia: true, frases: [] } : r.parsed_output;
    const { frases, descartadas } = saida.sem_evidencia ? { frases: [], descartadas: 0 } : conferirCitacoes(saida, evidencias);
    if (descartadas) console.warn(`[perguntar] ${descartadas} frase(s) sem citação válida descartada(s)`);

    const semEvidencia = frases.length === 0;
    if (semEvidencia) lacunas.push("sem_evidencia");
    const texto = semEvidencia
      ? `${prefixo}${SEM_REGISTRO}`
      : prefixo + frases.map((f) => `${f.texto} ${f.citacoes.map(rotuloCitacao).join(" ")}`).join(" ");
    const citadas = new Set(frases.flatMap((f) => f.citacoes.map((e) => e.id))).size;
    const ms = Date.now() - t0;
    await registrarConsulta(c, userId, plano, evidencias.length, citadas, ms, usd, lacunas);
    return { ...base, texto, frases, semEvidencia, usd, ms };
  });
}

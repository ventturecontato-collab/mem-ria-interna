// memoria.rotear · Haiku 5.5, esforço low, saída estruturada, com prazo; não vê memória nenhuma.
// Plano B: sem chave, recusa, prazo estourado ou plano inválido → plano pela regra (regex pt-BR).
// A janela de tempo é sempre conferida pela regra determinística (tempo.ts): se a pergunta tem uma
// expressão que a regra entende, a regra vence (o modelo pode errar "mês passado"; a regra, não).
import * as z from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { claude, registrarUso } from "./claude.ts";
import { config } from "./config.ts";
import type { Cliente } from "./db.ts";
import { DIAS, dataLocal, diaDaSemana, MESES, resolverJanela, semAcento, type Janela } from "./tempo.ts";

export const CLASSES = ["dia", "entidade_assunto_tempo", "decisao_reuniao", "estado_atual", "temas"] as const;
export const PAPEIS = ["falante", "mencao", "falante_ou_mencao", "nenhum"] as const;
export const ARESTAS = ["decide", "assume", "fala_sobre", "participa_de", "reune_com", "fala_em"] as const;

export type Plano = {
  classe: (typeof CLASSES)[number];
  janela: Janela | null;
  entidades: string[];
  papel: (typeof PAPEIS)[number];
  termos: string[];
  arestas: string[];
  saltos: number;
  origem: "modelo" | "regra";
  origemJanela: "modelo" | "regra" | "nenhuma";
};

const SaidaPlano = z.object({
  classe: z.enum(CLASSES),
  tem_janela: z.boolean(),
  janela_de: z.string().nullable(),
  janela_ate: z.string().nullable(),
  interpretacao: z.string().nullable(),
  entidades: z.array(z.string()),
  papel: z.enum(PAPEIS),
  termos: z.array(z.string()),
  arestas: z.array(z.enum(ARESTAS)),
  saltos: z.number().int(),
});

const SISTEMA = `Você planeja a busca numa memória pessoal (fala transcrita e texto de tela, em pt-BR).
Não responde à pergunta: só devolve o plano.

classe:
- dia: "como foi terça?", "o que fiz ontem?" (um dia inteiro)
- entidade_assunto_tempo: alguém + um assunto (+ período): "o que o João disse sobre o orçamento mês passado?"
- decisao_reuniao: "o que foi decidido na reunião com o cliente?"
- estado_atual: "qual é o prazo do projeto Z?" (o valor que vale agora)
- temas: "quais assuntos dominaram a semana?"

janela (America/Sao_Paulo, datas AAAA-MM-DD, inclusivas), sempre com a interpretação dita:
- "terça passada" / "na terça" = a última terça antes de hoje
- "semana passada" = segunda a domingo anteriores
- "mês passado" = o mês-calendário anterior inteiro
- sem expressão de tempo → tem_janela = false, datas null

entidades: só nomes próprios citados na pergunta (pessoas, projetos, empresas), como escritos.
papel: como a entidade deve aparecer: falante (ela disse), mencao (falaram dela), falante_ou_mencao, nenhum.
termos: 1 a 4 termos de busca do assunto, incluindo até 3 sinônimos (ex.: orçamento, budget, verba). Sem nomes de pessoas nem datas.
arestas e saltos (0–2): ligações do grafo que ajudam; saltos 0 se nenhuma.`;

const STOP = new Set(
  ("o a os as um uma uns umas de do da dos das em no na nos nas por para pra com sem sobre que qual quais quando " +
    "quem como onde e ou foi era sao ser estar esta estava eu me mim meu minha voce ele ela eles elas isso esse essa " +
    "aquele aquela disse falou falei fala falaram dito ficou mais menos ja ainda nao sim tem tinha ter vi ver viu " +
    "passado passada passados ultimo ultima ultimos hoje ontem anteontem semana mes ano dia dias " +
    "segunda terca quarta quinta sexta sabado domingo feira lembra lembro sabe saber algo alguma algum coisa coisas " +
    "quanto quanta quantos quantas falado falada fazer feito")
    .split(" "),
);
for (const m of MESES) STOP.add(semAcento(m));

function primeiraLetraMaiuscula(p: string): boolean {
  return /^\p{Lu}/u.test(p);
}

/** Plano B: só regex e listas. */
export function planoPelaRegra(pergunta: string, agora: Date): Plano {
  const p = semAcento(pergunta);
  const janela = resolverJanela(pergunta, agora);
  let classe: Plano["classe"] = "entidade_assunto_tempo";
  if (/\b(como foi|o que (eu )?fiz|resumo d[oa])\b/.test(p) && janela && janela.de === janela.ate) classe = "dia";
  else if (/\bdecid|\bdecisao|\bdecisoes|\bcombinad/.test(p)) classe = "decisao_reuniao";
  else if (/\b(qual (e|eh) o|qual o|quanto (e|esta)|atual|agora|ainda)\b/.test(p)) classe = "estado_atual";
  else if (/\b(temas|assuntos|sobre o que)\b/.test(p)) classe = "temas";

  const palavras = pergunta.replace(/[?!.,;:"“”()]/g, " ").split(/\s+/).filter(Boolean);
  const entidades: string[] = [];
  palavras.forEach((w, i) => {
    const norm = semAcento(w);
    if (i > 0 && primeiraLetraMaiuscula(w) && !STOP.has(norm) && w.length > 1) entidades.push(w);
  });
  // "projeto Z", "cliente X": junta o substantivo com a letra/nome seguinte
  const mProjeto = pergunta.match(/\b(projeto|cliente|empresa)\s+(\p{Lu}[\p{L}\d]*)/iu);
  if (mProjeto) {
    const nome = `${mProjeto[1]!.toLowerCase()} ${mProjeto[2]}`;
    const i = entidades.indexOf(mProjeto[2]!);
    if (i >= 0) entidades.splice(i, 1);
    entidades.push(nome);
  }
  const ents = new Set(entidades.map(semAcento));
  const termos = palavras
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 2 && !STOP.has(semAcento(w)) && !ents.has(semAcento(w)) && !/^\d/.test(w))
    .filter((w) => !entidades.some((e) => semAcento(e).includes(semAcento(w))));
  const pessoa = entidades.length > 0 && !mProjeto;
  return {
    classe,
    janela,
    entidades,
    papel: pessoa ? "falante_ou_mencao" : entidades.length ? "mencao" : "nenhum",
    termos: [...new Set(termos)].slice(0, 4),
    arestas: [],
    saltos: 0,
    origem: "regra",
    origemJanela: janela ? "regra" : "nenhuma",
  };
}

const DATA = /^\d{4}-\d{2}-\d{2}$/;

/** validarPlano: listas fechadas, datas válidas, de ≤ até, saltos 0–2, termos não vazios. */
export function validarPlano(s: z.infer<typeof SaidaPlano>): string | null {
  if (!CLASSES.includes(s.classe)) return "classe";
  if (s.tem_janela) {
    if (!s.janela_de || !s.janela_ate || !DATA.test(s.janela_de) || !DATA.test(s.janela_ate)) return "datas";
    if (Number.isNaN(Date.parse(s.janela_de)) || Number.isNaN(Date.parse(s.janela_ate))) return "datas";
    if (s.janela_de > s.janela_ate) return "janela invertida";
  }
  if (s.saltos < 0 || s.saltos > 2) return "saltos";
  if (s.classe !== "dia" && s.classe !== "temas" && s.termos.length === 0 && s.entidades.length === 0) return "termos";
  return null;
}

export async function rotear(c: Cliente, userId: string, pergunta: string, agora: Date): Promise<Plano> {
  const regra = planoPelaRegra(pergunta, agora);
  const cli = claude();
  if (!cli) return regra;

  const hoje = dataLocal(agora);
  const t0 = Date.now();
  try {
    const r = await cli.messages.parse(
      {
        model: config.modeloRotear,
        max_tokens: 1500,
        system: [{ type: "text", text: SISTEMA, cache_control: { type: "ephemeral" } }],
        output_config: { effort: "low", format: zodOutputFormat(SaidaPlano) },
        messages: [
          {
            role: "user",
            content: `Hoje é ${DIAS[diaDaSemana(hoje)]}, ${hoje} (America/Sao_Paulo).\nPergunta: ${pergunta}`,
          },
        ],
      },
      { timeout: config.prazoRotearMs, maxRetries: 0 },
    );
    await registrarUso(c, userId, "memoria.rotear", config.modeloRotear, r.usage, Date.now() - t0);
    const s = r.parsed_output;
    if (r.stop_reason === "refusal" || !s || validarPlano(s)) return regra;

    let janela: Janela | null =
      s.tem_janela && s.janela_de && s.janela_ate
        ? { de: s.janela_de, ate: s.janela_ate, interpretacao: s.interpretacao ?? `${s.janela_de} a ${s.janela_ate}` }
        : null;
    let origemJanela: Plano["origemJanela"] = janela ? "modelo" : "nenhuma";
    if (regra.janela) {
      janela = regra.janela; // a regra determinística vence quando entende a expressão
      origemJanela = "regra";
    }
    return {
      classe: s.classe,
      janela,
      entidades: s.entidades,
      papel: s.entidades.length ? s.papel : "nenhum",
      termos: [...new Set(s.termos.map((t) => t.trim()).filter(Boolean))].slice(0, 4),
      arestas: s.arestas,
      saltos: Math.min(2, Math.max(0, s.saltos)),
      origem: "modelo",
      origemJanela,
    };
  } catch (e) {
    console.warn(`[rotear] plano pela regra (${(e as Error).message.slice(0, 120)})`);
    return regra;
  }
}

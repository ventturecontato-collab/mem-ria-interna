// Vetores e rerank no próprio PC (ONNX Runtime via @huggingface/transformers; GPU pelo DirectML, CPU de reserva).
//   * vetores: BGE-M3 (Xenova/bge-m3, MIT), 1024 dimensões, pooling CLS, normalizado
//   * rerank:  bge-reranker-v2-m3 (onnx-community, Apache-2.0), cross-encoder (pergunta, documento) → nota
// Os modelos ficam em %LOCALAPPDATA%\MemoriaAmbiente\modelos\hf e são baixados uma vez por `npm run vetorizar`
// (garantirModelos, com o curl do Windows). Aqui nada vai para a internet: allowRemoteModels = false.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AutoModel,
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  type PreTrainedModel,
  type PreTrainedTokenizer,
  type Tensor,
} from "@huggingface/transformers";
import { config } from "./config.ts";

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = config.pastaModelos;

const MAX_TOKENS_DOC = 2048; // o resto do segmento continua achável pelo índice de texto
const MAX_TOKENS_RERANK = 512;
const LOTE = 8;
// tokens por chamada (lote × maior texto). Lote grande demais trava a GPU por mais de ~2 s e o Windows a reinicia
// (TDR, HRESULT 0x887A0006): 8 × 2048 já derrubou. Textos longos vão sozinhos ou em dupla.
const ORCAMENTO_TOKENS = 4096;

const ARQUIVOS: Record<string, string[]> = {
  [config.repoEmbedding]: ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "onnx/model_fp16.onnx"],
  [config.repoRerank]: ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "onnx/model_fp16.onnx"],
};

/** Baixa o que faltar (uns 2,2 GB na primeira vez). Usa o curl.exe do Windows: retoma downloads interrompidos. */
export function garantirModelos(log: (msg: string) => void = console.log): void {
  for (const [repo, arquivos] of Object.entries(ARQUIVOS)) {
    for (const arq of arquivos) {
      const destino = join(config.pastaModelos, repo, arq);
      if (existsSync(destino) && statSync(destino).size > 0) continue;
      mkdirSync(dirname(destino), { recursive: true });
      log(`baixando ${repo}/${arq}…`);
      const parcial = `${destino}.parcial`;
      execFileSync(
        "curl.exe",
        ["-sfL", "--retry", "5", "-C", "-", "-o", parcial, `https://huggingface.co/${repo}/resolve/main/${arq}`],
        { stdio: "inherit" },
      );
      renameSync(parcial, destino);
    }
  }
}

export const modelosBaixados = (): boolean =>
  Object.entries(ARQUIVOS).every(([repo, arqs]) => arqs.every((a) => existsSync(join(config.pastaModelos, repo, a))));

type Par<M> = { tok: PreTrainedTokenizer; modelo: M; dispositivo: string };

async function carregar<M>(repo: string, classe: { from_pretrained(r: string, o: object): Promise<M> }): Promise<Par<M>> {
  if (!modelosBaixados()) throw new Error("modelos locais não baixados: rode npm run vetorizar");
  const tok = await AutoTokenizer.from_pretrained(repo);
  const preferido = config.dispositivoModelos;
  try {
    const modelo = await classe.from_pretrained(repo, { device: preferido, dtype: "fp16" });
    return { tok, modelo, dispositivo: preferido };
  } catch (e) {
    if (preferido === "cpu") throw e;
    console.warn(`[vetores] ${repo} não abriu em ${preferido} (${String(e).slice(0, 160)}); usando CPU`);
    const modelo = await classe.from_pretrained(repo, { device: "cpu", dtype: "fp16" });
    return { tok, modelo, dispositivo: "cpu" };
  }
}

// um carregamento por processo; se falhar, a próxima chamada tenta de novo
let vetorizador: Promise<Par<PreTrainedModel>> | null = null;
let reranker: Promise<Par<PreTrainedModel>> | null = null;

function obterVetorizador(): Promise<Par<PreTrainedModel>> {
  vetorizador ??= carregar(config.repoEmbedding, AutoModel).then(
    (p) => (console.log(`[vetores] BGE-M3 pronto (${p.dispositivo})`), p),
    (e) => ((vetorizador = null), Promise.reject(e)),
  );
  return vetorizador;
}

function obterReranker(): Promise<Par<PreTrainedModel>> {
  reranker ??= carregar(config.repoRerank, AutoModelForSequenceClassification).then(
    (p) => (console.log(`[vetores] reranker pronto (${p.dispositivo})`), p),
    (e) => ((reranker = null), Promise.reject(e)),
  );
  return reranker;
}

// o ONNX Runtime não gosta de duas execuções ao mesmo tempo na mesma sessão da GPU: uma fila simples
let vez: Promise<unknown> = Promise.resolve();
function emFila<T>(f: () => Promise<T>): Promise<T> {
  const r = vez.then(f, f);
  vez = r.catch(() => undefined);
  return r;
}

// GPU reiniciada pelo Windows (ou driver trocado): a sessão fica inútil. Descarta o modelo para recarregar na próxima.
const GPU_PERDIDA = /887A000[5-7]|device (removed|hung|reset)|DML/i;
async function rodar<T>(qual: "vetorizador" | "reranker", f: () => Promise<T>): Promise<T> {
  try {
    return await emFila(f);
  } catch (e) {
    if (GPU_PERDIDA.test(String(e))) {
      console.warn(`[vetores] a GPU parou de responder; o ${qual} será recarregado na próxima chamada`);
      if (qual === "vetorizador") vetorizador = null;
      else reranker = null;
    }
    throw e;
  }
}

/** Agrupa índices (já ordenados por tamanho) em lotes que respeitam LOTE e ORCAMENTO_TOKENS. */
export function lotesPorOrcamento(tamanhos: number[], ordem: number[], lote = LOTE, orcamento = ORCAMENTO_TOKENS): number[][] {
  const lotes: number[][] = [];
  let atual: number[] = [];
  let maior = 0;
  for (const i of ordem) {
    const t = tamanhos[i]!;
    const novoMaior = Math.max(maior, t);
    if (atual.length && (atual.length + 1 > lote || (atual.length + 1) * novoMaior > orcamento)) {
      lotes.push(atual);
      atual = [];
      maior = 0;
    }
    atual.push(i);
    maior = Math.max(maior, t);
  }
  if (atual.length) lotes.push(atual);
  return lotes;
}

/** Vetor CLS normalizado de cada texto (mesma ordem da entrada). */
async function vetoresDe(textos: string[]): Promise<number[][]> {
  const { tok, modelo } = await obterVetorizador();
  const saida: number[][] = new Array(textos.length);
  // lotes de tamanho parecido (menos preenchimento desperdiçado) e dentro do orçamento de tokens
  const tamanhos = textos.map((t) => Math.min(tok.encode(t).length, MAX_TOKENS_DOC));
  const ordem = tamanhos.map((_, i) => i).sort((a, b) => tamanhos[a]! - tamanhos[b]!);
  for (const idx of lotesPorOrcamento(tamanhos, ordem)) {
    const entrada = tok(idx.map((i) => textos[i]!), { padding: true, truncation: true, max_length: MAX_TOKENS_DOC });
    const { last_hidden_state } = (await rodar("vetorizador", () => modelo(entrada))) as { last_hidden_state: Tensor };
    const h = last_hidden_state.to("float32");
    const [b, t, d] = h.dims as [number, number, number];
    const dados = h.data as Float32Array;
    for (let j = 0; j < b; j++) {
      const cls = dados.subarray(j * t * d, j * t * d + d);
      let norma = 0;
      for (const x of cls) norma += x * x;
      norma = Math.sqrt(norma) || 1;
      saida[idx[j]!] = Array.from(cls, (x) => x / norma);
    }
  }
  return saida;
}

export const embutirDocumentos = (textos: string[]): Promise<number[][]> => (textos.length ? vetoresDe(textos) : Promise.resolve([]));

export async function embutirConsulta(texto: string): Promise<number[]> {
  return (await vetoresDe([texto]))[0]!;
}

/** Reordena os candidatos; devolve os índices na nova ordem (os topK primeiros). */
export async function reranquear(pergunta: string, documentos: string[], topK: number): Promise<number[] | null> {
  if (documentos.length <= 1) return null;
  const { tok, modelo } = await obterReranker();
  const notas: number[] = [];
  for (let k = 0; k < documentos.length; k += LOTE) {
    const docs = documentos.slice(k, k + LOTE);
    const entrada = tok(new Array(docs.length).fill(pergunta), {
      text_pair: docs,
      padding: true,
      truncation: true,
      max_length: MAX_TOKENS_RERANK,
    });
    const { logits } = (await rodar("reranker", () => modelo(entrada))) as { logits: Tensor };
    notas.push(...Array.from(logits.to("float32").data as Float32Array));
  }
  return notas
    .map((n, i) => [n, i] as const)
    .sort((a, b) => b[0] - a[0])
    .slice(0, topK)
    .map(([, i]) => i);
}

/** Carrega os dois modelos em segundo plano (o servidor chama ao subir: a primeira pergunta não espera). */
export function aquecer(): void {
  if (!modelosBaixados()) {
    console.warn("[vetores] modelos locais não baixados: rode npm run vetorizar (a busca segue só com o texto)");
    return;
  }
  obterVetorizador().catch((e) => console.warn(`[vetores] BGE-M3 indisponível: ${e}`));
  obterReranker().catch((e) => console.warn(`[vetores] reranker indisponível: ${e}`));
}

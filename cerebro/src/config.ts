// Configuração única, lida do .env da pasta "cerebro".
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const RAIZ = join(dirname(fileURLToPath(import.meta.url)), "..");

const arquivoEnv = join(RAIZ, ".env");
if (existsSync(arquivoEnv)) process.loadEnvFile(arquivoEnv);

function obrigatoria(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável ${nome} ausente no .env`);
  return v;
}

function numero(nome: string, padrao: number): number {
  const v = process.env[nome];
  return v ? Number(v) : padrao;
}

export const config = {
  databaseUrl: obrigatoria("DATABASE_URL"),
  databaseAdminUrl: process.env.DATABASE_ADMIN_URL ?? "",
  usuarioId: obrigatoria("MEMORIA_USUARIO_ID"),
  token: obrigatoria("MEMORIA_TOKEN"),
  porta: numero("PORTA", 8787),
  fuso: "America/Sao_Paulo",

  // S1 · episódios e segmentos
  gapEpisodioS: numero("GAP_EPISODIO_S", 90), // silêncio que fecha um episódio (desenho: 60–120 s)
  gapTelaS: numero("GAP_TELA_S", 600), // na tela, o mesmo app e título continuam o episódio (vídeo, leitura)
  segmentoMaxS: numero("SEGMENTO_MAX_S", 300), // segmento de até 5 min
  ecoJanelaMs: 2000, // frase igual no mic e no loopback em ±2 s fica só uma

  // Claude
  modeloRotear: process.env.MODELO_ROTEAR ?? "claude-haiku-5-5",
  modeloPortao: process.env.MODELO_PORTAO ?? "claude-haiku-5-5",
  modeloPerguntar: process.env.MODELO_PERGUNTAR ?? "claude-opus-5-5",
  modeloResumoEpisodio: process.env.MODELO_RESUMO_EPISODIO ?? "claude-haiku-5-5", // supervisor: anota cada episódio
  modeloResumo: process.env.MODELO_RESUMO ?? "claude-opus-5-5", // supervisor: resumo do período
  prazoRotearMs: numero("PRAZO_ROTEAR_MS", 3000), // desenho: 800 ms; acima disso cai no plano pela regra

  // Vetores e rerank locais (ONNX, no próprio PC; nada da busca sai da máquina)
  modeloEmbedding: "bge-m3", // gravado em segmentos.modelo_embedding
  repoEmbedding: "Xenova/bge-m3",
  repoRerank: "onnx-community/bge-reranker-v2-m3-ONNX",
  dimsEmbedding: 1024,
  pastaModelos: join(process.env.LOCALAPPDATA ?? join(RAIZ, ".."), "MemoriaAmbiente", "modelos", "hf"),
  dispositivoModelos: process.env.DISPOSITIVO_MODELOS ?? "dml", // dml (GPU pelo DirectML) ou cpu

  // Busca
  rrfK: 60,
  porPerna: 20,
  candidatos: 40,
  evidencias: 10,
} as const;

// Preço por milhão de tokens (entrada / saída), conferido na referência da API em 14/12/2026.
// O Haiku 5.5 cobra mais quando um pedido passa de 100 mil tokens de entrada.
export const PRECOS: Record<string, { entrada: number; saida: number; acima100k?: { entrada: number; saida: number } }> = {
  "claude-haiku-5-5": { entrada: 0.1, saida: 0.5, acima100k: { entrada: 0.5, saida: 2.5 } },
  "claude-sonnet-5-5": { entrada: 2, saida: 10 },
  "claude-opus-5-5": { entrada: 4, saida: 20 },
};

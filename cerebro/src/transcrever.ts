// "Edge Function transcrever": proxy do ASR. O PC manda o trecho WAV (16 kHz mono) com os metadados em
// x-memoria-meta (base64 de JSON); aqui ele vira falas com horário absoluto e entra pelo mesmo ingerir().
// O áudio não é guardado: só passa por aqui a caminho do provedor.
//
// Provedores (ASR_PROVEDOR):
//   openai   (padrão) gpt-transcribe. A OPENAI_API_KEY é lida SÓ neste arquivo: a OpenAI serve só para transcrever.
//   deepgram Nova-3 pt-BR (alternativa, DEEPGRAM_API_KEY).
// Sem chave, ou com o provedor fora do ar / limitando (429, 5xx), a rota responde 503 e o PC guarda o trecho na
// fila e reenvia com espera crescente (até o limite de espera dele).
import * as z from "zod";
import { comUsuario } from "./db.ts";
import { cortado, ingerir, type ObservacaoEntrada, type ResultadoIngestao } from "./ingerir.ts";

export const MetaTrecho = z.object({
  id: z.string().min(10).max(48),
  canal: z.enum(["mic", "loopback"]),
  ts_inicio: z.iso.datetime({ offset: true }),
  ts_fim: z.iso.datetime({ offset: true }),
  dispositivo: cortado(200).nullish(),
  app: cortado(200).nullish(),
  titulo: cortado(500).nullish(),
  em_chamada: z.boolean().optional(),
  vad_ratio: z.number().optional(),
  interlocutor: cortado(120).nullish(),
});
export type MetaTrecho = z.infer<typeof MetaTrecho>;

export type Fala = { inicioS: number; fimS: number; texto: string; confianca: number | null };

/** O provedor não pode atender agora (sem chave, fora do ar, limite de taxa): o PC tenta de novo depois. */
export class SemProvedor extends Error {}

// ---------------------------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------------------------

/** US$ por minuto de áudio (tabela da OpenAI conferida em 14/12/2026). */
export const PRECO_MINUTO: Record<string, number> = {
  "gpt-transcribe": 0.0045,
  "gpt-4o-transcribe": 0.006,
  "gpt-4o-mini-transcribe": 0.003,
  "whisper-1": 0.006,
};

const RespostaOpenAI = z.object({
  text: z.string(),
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).optional(),
  usage: z.unknown().optional(),
});

/** Resposta da OpenAI → falas. Sem segmentos (o normal no gpt-transcribe), o trecho inteiro é uma fala. */
export function falasDaOpenAI(resposta: unknown, duracaoS: number): Fala[] {
  const r = RespostaOpenAI.parse(resposta);
  if (r.segments?.length) {
    return r.segments
      .filter((s) => s.text.trim())
      .map((s) => ({ inicioS: s.start, fimS: s.end, texto: s.text.trim(), confianca: null }));
  }
  const texto = r.text.trim();
  return texto ? [{ inicioS: 0, fimS: duracaoS, texto, confianca: null }] : [];
}

function modeloOpenAI(): string {
  return process.env.OPENAI_MODELO_TRANSCRICAO || "gpt-transcribe";
}

async function chamarOpenAI(wav: Buffer, comIdioma: boolean): Promise<Response> {
  const modelo = modeloOpenAI();
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "trecho.wav");
  form.append("model", modelo);
  form.append("response_format", "json");
  form.append("temperature", "0");
  if (comIdioma) form.append(modelo === "gpt-transcribe" ? "languages[]" : "language", "pt");
  if (modelo === "gpt-transcribe") {
    for (const p of (process.env.OPENAI_PALAVRAS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      form.append("keywords[]", p);
    }
  }
  return fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(90_000),
  });
}

let avisouIdioma = false;

async function openai(wav: Buffer, duracaoS: number): Promise<Fala[]> {
  if (!process.env.OPENAI_API_KEY) throw new SemProvedor("OPENAI_API_KEY ausente no .env");
  let r: Response;
  try {
    r = await chamarOpenAI(wav, true);
    if (r.status === 400) {
      const erro = await r.text();
      if (!/language/i.test(erro)) throw new Error(`OpenAI 400: ${erro.slice(0, 300)}`);
      if (!avisouIdioma) {
        console.warn(`[transcrever] a OpenAI recusou o idioma "pt" (${erro.slice(0, 160)}); seguindo com detecção automática`);
        avisouIdioma = true;
      }
      r = await chamarOpenAI(wav, false);
    }
  } catch (e) {
    if ((e as Error).name === "TimeoutError" || (e as Error).name === "TypeError") {
      throw new SemProvedor(`OpenAI inacessível: ${(e as Error).message}`);
    }
    throw e;
  }
  if (r.status === 429 || r.status >= 500) throw new SemProvedor(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`);
  if (r.status === 401 || r.status === 403) throw new SemProvedor(`OpenAI recusou a chave (${r.status})`);
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return falasDaOpenAI(await r.json(), duracaoS);
}

// ---------------------------------------------------------------------------------------------
// Deepgram (alternativa)
// ---------------------------------------------------------------------------------------------

const RespostaDeepgram = z.object({
  results: z.object({
    utterances: z
      .array(z.object({ start: z.number(), end: z.number(), transcript: z.string(), confidence: z.number().optional() }))
      .optional(),
    channels: z.array(
      z.object({ alternatives: z.array(z.object({ transcript: z.string(), confidence: z.number().optional() })) }),
    ),
  }),
});

async function deepgram(wav: Buffer, duracaoS: number): Promise<Fala[]> {
  const chave = process.env.DEEPGRAM_API_KEY;
  if (!chave) throw new SemProvedor("DEEPGRAM_API_KEY ausente no .env");
  const params = new URLSearchParams({
    model: process.env.DEEPGRAM_MODELO ?? "nova-3",
    language: "pt-BR",
    smart_format: "true",
    punctuate: "true",
    utterances: "true",
  });
  const r = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
    method: "POST",
    headers: { authorization: `Token ${chave}`, "content-type": "audio/wav" },
    body: new Uint8Array(wav),
    signal: AbortSignal.timeout(60_000),
  });
  if (r.status === 429 || r.status >= 500) throw new SemProvedor(`Deepgram ${r.status}`);
  if (!r.ok) throw new Error(`Deepgram ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = RespostaDeepgram.parse(await r.json());
  const falas = d.results.utterances ?? [];
  if (falas.length) {
    return falas.map((u) => ({ inicioS: u.start, fimS: u.end, texto: u.transcript, confianca: u.confidence ?? null }));
  }
  const alt = d.results.channels[0]?.alternatives[0];
  return alt?.transcript ? [{ inicioS: 0, fimS: duracaoS, texto: alt.transcript, confianca: alt.confidence ?? null }] : [];
}

// ---------------------------------------------------------------------------------------------

/** Duração de um WAV PCM a partir do cabeçalho (bytes por segundo × tamanho dos dados). */
export function duracaoWav(wav: Buffer): number {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("não é WAV");
  }
  let pos = 12;
  let bytesPorS = 0;
  while (pos + 8 <= wav.length) {
    const id = wav.toString("ascii", pos, pos + 4);
    const tam = wav.readUInt32LE(pos + 4);
    if (id === "fmt ") bytesPorS = wav.readUInt32LE(pos + 16);
    if (id === "data") return bytesPorS ? Math.min(tam, wav.length - pos - 8) / bytesPorS : 0;
    pos += 8 + tam + (tam % 2);
  }
  throw new Error("WAV sem bloco de dados");
}

/** Falas → observações com horário absoluto (início do trecho + deslocamento da fala). */
export function paraObservacoes(meta: MetaTrecho, falas: Fala[], provedor: string): ObservacaoEntrada[] {
  const base = new Date(meta.ts_inicio).getTime();
  const fimTrecho = new Date(meta.ts_fim).getTime();
  return falas
    .filter((f) => f.texto.trim())
    .map((f, i) => {
      const ini = Math.min(base + Math.round(f.inicioS * 1000), fimTrecho);
      const fim = Math.max(ini, Math.min(base + Math.round(f.fimS * 1000), fimTrecho));
      return {
        id: `${meta.id}-${i}`,
        canal: meta.canal,
        ts_inicio: new Date(ini).toISOString(),
        ts_fim: new Date(fim).toISOString(),
        falante: meta.interlocutor ?? null,
        dispositivo: meta.dispositivo ?? null,
        app: meta.app ?? null,
        titulo: meta.titulo || null,
        texto: f.texto.trim(),
        confianca: f.confianca,
        meta: { trecho: meta.id, asr: provedor, em_chamada: meta.em_chamada ?? null, vad_ratio: meta.vad_ratio ?? null },
      };
    });
}

async function registrarCusto(userId: string, modelo: string, duracaoS: number, ms: number): Promise<number> {
  const usd = ((PRECO_MINUTO[modelo] ?? 0) * duracaoS) / 60;
  await comUsuario(userId, (c) =>
    c.query("insert into uso_modelo (user_id, ficha, modelo, usd, ms) values ($1, 'captura.transcrever', $2, $3, $4)", [
      userId, modelo, usd, ms,
    ]),
  );
  return usd;
}

export async function transcrever(
  userId: string,
  meta: MetaTrecho,
  wav: Buffer,
): Promise<ResultadoIngestao & { falas: number; provedor: string; usd: number }> {
  const duracao = duracaoWav(wav);
  const inicio = Date.now();
  const usarDeepgram = (process.env.ASR_PROVEDOR ?? "openai") === "deepgram";
  const modelo = usarDeepgram ? (process.env.DEEPGRAM_MODELO ?? "nova-3") : modeloOpenAI();
  const provedor = `${usarDeepgram ? "deepgram" : "openai"}/${modelo}`;
  const falas = usarDeepgram ? await deepgram(wav, duracao) : await openai(wav, duracao);
  const usd = usarDeepgram ? 0 : await registrarCusto(userId, modelo, duracao, Date.now() - inicio);
  const obs = paraObservacoes(meta, falas, provedor);
  if (!obs.length) return { recebidas: 0, gravadas: 0, filtradas: 0, redacoes: 0, falas: 0, provedor, usd };
  return { ...(await ingerir(userId, obs)), falas: obs.length, provedor, usd };
}

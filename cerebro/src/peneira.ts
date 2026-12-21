// S2 · heurísticas grátis no servidor: o que barra aqui continua no L0 (evidência), mas não vira segmento.
import { semAcento } from "./tempo.ts";

// Frases que o Whisper e parentes "ouvem" no silêncio ou em música
const ALUCINACOES = [
  "legendas pela comunidade amara.org",
  "legendas pela comunidade amara",
  "obrigado por assistir",
  "obrigada por assistir",
  "inscreva-se no canal",
  "se inscreva no canal",
  "deixe seu like",
  "ate o proximo video",
  "transcricao e legendas",
  "subtitles by the amara.org community",
  "thanks for watching",
];

export type ObsParaPeneira = { canal: "mic" | "loopback" | "tela"; texto: string; confianca?: number | null };

/** Devolve o motivo do descarte, ou null se passa. */
export function peneiraS2(o: ObsParaPeneira): string | null {
  const t = semAcento(o.texto).replace(/\s+/g, " ").trim();
  if (!t) return "vazio";
  if (o.canal === "tela") return null; // o PC já fez dHash/SimHash; texto de tela passa
  const limpo = t.replace(/[.!?…,"'“”]/g, "").trim();
  if (ALUCINACOES.some((a) => limpo === a || (limpo.includes(a) && limpo.length < a.length + 25))) {
    return "alucinacao_asr";
  }
  const palavras = limpo.split(" ").filter((p) => /\p{L}/u.test(p));
  if (palavras.length < 2) return "poucas_palavras";
  if (o.confianca != null && o.confianca < 0.4) return "confianca_baixa";
  return null;
}

/** Normaliza para comparar frases (dedupe do eco mic × loopback). */
export function normalizarFrase(s: string): string {
  return semAcento(s).replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Uma frase do mic é eco do loopback quando o texto é igual ou está contido nele. */
export function ehEco(mic: string, loopback: string): boolean {
  const a = normalizarFrase(mic);
  const b = normalizarFrase(loopback);
  if (!a || !b) return false;
  return a === b || (a.length >= 12 && b.includes(a));
}

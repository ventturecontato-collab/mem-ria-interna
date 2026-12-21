// A régua: Recall@10, MRR e violações de janela sobre as perguntas rotuladas.
// Uso: npm run regua                  → só recuperação, plano pela regra, sem modelo nenhum (grátis)
//      npm run regua -- --com-modelo  → plano Haiku + embeddings/rerank (se houver chave), sem o Opus
//      npm run regua -- --com-resposta → tudo, inclusive a resposta do Opus (custa; confere abstenção e citações)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, RAIZ } from "../src/config.ts";
import { comUsuario, pool } from "../src/db.ts";
import { perguntar, recuperar, type Evidencia } from "../src/perguntar.ts";
import { semAcento } from "../src/tempo.ts";

type Alvo = { dia: string; contem: string };
type Item = { id: string; tipo: string; pergunta: string; esperado: Alvo[]; proibido?: Alvo[] };
const arquivo = JSON.parse(readFileSync(join(RAIZ, "scripts", "dados", "perguntas.json"), "utf8")) as {
  agora: string;
  perguntas: Item[];
};
const agora = new Date(arquivo.agora);
const comModelo = process.argv.includes("--com-modelo") || process.argv.includes("--com-resposta");
const comResposta = process.argv.includes("--com-resposta");

const bate = (e: Evidencia, a: Alvo) => e.dia === a.dia && semAcento(e.texto).includes(semAcento(a.contem));

let somaRecall = 0;
let somaRr = 0;
let comAlvo = 0;
let violacoes = 0;
let abstencoesCertas = 0;
let abstencoes = 0;
let usd = 0;
const tempos: number[] = [];

for (const q of arquivo.perguntas) {
  const t0 = Date.now();
  let evidencias: Evidencia[];
  let detalhe = "";
  if (comResposta) {
    const r = await perguntar(config.usuarioId, q.pergunta, { agora });
    evidencias = r.evidencias;
    usd += r.usd;
    detalhe = `\n      ${r.buscouPor}\n      R: ${r.texto}`;
    if (!q.esperado.length) {
      abstencoes++;
      if (r.semEvidencia) abstencoesCertas++;
    }
  } else {
    const r = await comUsuario(config.usuarioId, (c) => recuperar(c, config.usuarioId, q.pergunta, agora, !comModelo));
    evidencias = r.evidencias;
    detalhe = `\n      plano: ${r.plano.classe} · ${r.plano.janela?.interpretacao ?? "sem janela"} · entidades [${r.plano.entidades.join(", ")}] · termos [${r.plano.termos.join(", ")}] · rota ${r.rota}${r.relaxado ? " (filtro relaxado)" : ""}`;
  }
  tempos.push(Date.now() - t0);
  const top = evidencias.slice(0, 10);
  const proibidos = (q.proibido ?? []).filter((a) => top.some((e) => bate(e, a))).length;
  violacoes += proibidos;

  let linha: string;
  if (q.esperado.length) {
    comAlvo++;
    const achados = q.esperado.filter((a) => top.some((e) => bate(e, a))).length;
    const recall = achados / q.esperado.length;
    const pos = top.findIndex((e) => q.esperado.some((a) => bate(e, a)));
    const rr = pos >= 0 ? 1 / (pos + 1) : 0;
    somaRecall += recall;
    somaRr += rr;
    linha = `${recall === 1 ? "✓" : recall > 0 ? "~" : "✗"} ${q.id} [${q.tipo}] recall ${achados}/${q.esperado.length} · 1º acerto na posição ${pos >= 0 ? pos + 1 : "—"}`;
  } else {
    linha = `${top.length === 0 ? "✓" : "·"} ${q.id} [${q.tipo}] ${top.length} evidência(s) (abstenção: só o modelo decide)`;
  }
  if (proibidos) linha += ` · ⚠ ${proibidos} fora da janela`;
  console.log(`${linha}\n      "${q.pergunta}"${detalhe}`);
}

tempos.sort((a, b) => a - b);
const p95 = tempos[Math.min(tempos.length - 1, Math.ceil(tempos.length * 0.95) - 1)] ?? 0;
console.log("\n── régua ─────────────────────────────────");
console.log(`modo: ${comResposta ? "com resposta (Opus)" : comModelo ? "com modelo (plano + vetor)" : "sem modelo (regra + texto)"}`);
console.log(`Recall@10 médio: ${(somaRecall / comAlvo).toFixed(2)}   (portão: ≥ 0,80)`);
console.log(`MRR:             ${(somaRr / comAlvo).toFixed(2)}`);
console.log(`fora da janela:  ${violacoes}`);
if (comResposta) console.log(`abstenção certa: ${abstencoesCertas}/${abstencoes}   · custo US$ ${usd.toFixed(4)}`);
console.log(`p95:             ${p95} ms   (portão: ≤ 15 s)`);
await pool.end();

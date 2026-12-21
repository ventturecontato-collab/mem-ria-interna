// Vetores e rerank locais (BGE-M3 + bge-reranker-v2-m3). Pulado se os modelos não foram baixados (npm run vetorizar).
import assert from "node:assert/strict";
import { test } from "node:test";
import { embutirConsulta, embutirDocumentos, lotesPorOrcamento, modelosBaixados, reranquear } from "../src/vetores.ts";

const pular = !modelosBaixados() && "modelos locais não baixados";
const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

test("vetor: 1024 dimensões, norma 1, sentido parecido fica perto", { skip: pular }, async () => {
  const [orcamento, custo, almoco] = await embutirDocumentos([
    "Fechamos o orçamento do projeto em quarenta mil reais.",
    "Quanto vai custar o trabalho para o cliente?",
    "O almoço de hoje estava muito bom.",
  ]);
  assert.equal(orcamento!.length, 1024);
  assert.ok(Math.abs(Math.hypot(...orcamento!) - 1) < 1e-3);
  assert.ok(cos(orcamento!, custo!) > cos(orcamento!, almoco!));

  // consulta e documento usam o mesmo espaço
  const q = await embutirConsulta("o que combinamos sobre dinheiro?");
  assert.ok(cos(q, orcamento!) > cos(q, almoco!));
});

test("rerank: o documento certo vem primeiro", { skip: pular }, async () => {
  const docs = [
    "O almoço de hoje estava muito bom.",
    "A entrega ficou para o dia vinte de janeiro.",
    "Fechamos o orçamento do projeto em quarenta mil reais.",
  ];
  const ordem = await reranquear("qual foi o valor fechado do orçamento?", docs, 3);
  assert.equal(ordem?.[0], 2);
});

test("lotes: respeitam o tamanho máximo e o orçamento de tokens", () => {
  const tamanhos = [100, 120, 900, 2048, 2048, 2048, 50];
  const ordem = [6, 0, 1, 2, 3, 4, 5]; // já ordenado por tamanho
  const lotes = lotesPorOrcamento(tamanhos, ordem, 8, 4096);
  assert.deepEqual(lotes, [[6, 0, 1, 2], [3, 4], [5]]);
  for (const l of lotes) assert.ok(l.length * Math.max(...l.map((i) => tamanhos[i]!)) <= 4096);
  assert.deepEqual(lotesPorOrcamento([10, 10, 10], [0, 1, 2], 2, 4096), [[0, 1], [2]]);
});

// Supervisor sem banco e sem modelo: reconhecer o pedido de resumo e conferir as citações do resumo.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { montarTexto, pedidoDeResumo, type Evidencia } from "../src/supervisor.ts";

const HOJE = new Date("2026-12-22T10:00:00-03:00"); // terça-feira

describe("pedido de resumo", () => {
  it("reconhece o exemplo do dia anterior", () => {
    const p = pedidoDeResumo("me de um resumo do dia de ontem", HOJE);
    assert.deepEqual(p?.janela.de, "2026-12-21");
    assert.equal(p?.janela.ate, "2026-12-21");
    assert.equal(p?.foco, "");
  });

  it("entende acentos, datas, semana e o botão do painel", () => {
    assert.equal(pedidoDeResumo("Me dê um resumo completo de ontem, por favor", HOJE)?.foco, "");
    assert.equal(pedidoDeResumo("resumo do dia 18/12/2026", HOJE)?.janela.de, "2026-12-18");
    const semana = pedidoDeResumo("como foi minha semana passada?", HOJE);
    assert.equal(semana?.janela.de, "2026-12-14");
    assert.equal(semana?.janela.ate, "2026-12-20");
    assert.equal(pedidoDeResumo("o que eu fiz hoje?", HOJE)?.janela.de, "2026-12-22");
  });

  it("sem período, o resumo é de hoje", () => {
    assert.equal(pedidoDeResumo("faça um resumo", HOJE)?.janela.de, "2026-12-22");
  });

  it("guarda o foco do pedido", () => {
    assert.equal(pedidoDeResumo("resumo de ontem sobre o projeto Refaciale", HOJE)?.foco, "projeto Refaciale");
    assert.equal(pedidoDeResumo("resumo da semana passada com o Marcos", HOJE)?.foco, "Marcos");
  });

  it("não confunde pergunta comum com resumo", () => {
    assert.equal(pedidoDeResumo("o que o João disse sobre o orçamento mês passado?", HOJE), null);
    assert.equal(pedidoDeResumo("o que eu fiz com o orçamento?", HOJE), null);
    assert.equal(pedidoDeResumo("qual é o prazo do projeto Z?", HOJE), null);
  });
});

describe("montagem do resumo", () => {
  const ev = (id: string, hora: string): Evidencia => ({
    id, dia: "2026-12-21", hora, app: "Presencial", falante: "Eu", canal: "fala", cabecalho: "", texto: "",
  });
  const porId = new Map([["s1", ev("s1", "09:00")], ["s2", ev("s2", "14:30")]]);
  const resolver = (id: string) => (id === "ep:E1" ? "s1" : porId.has(id) ? id : null);

  it("cita pelo código, troca episódio pelo primeiro segmento e derruba item sem citação válida", () => {
    const { texto, citadas } = montarTexto(
      {
        sem_registro: false,
        visao_geral: [{ texto: "Dia de reuniões.", citacoes: ["ep:E1"] }, { texto: "Inventado.", citacoes: ["x9"] }],
        momentos: [{ dia: "2026-12-21", hora: "14:30", texto: "Fechou o orçamento [seg:falso]", citacoes: ["s2"] }],
        decisoes: [],
        pendencias: [{ texto: "Mandar a proposta", quem: "Eu", prazo: "sexta", citacoes: ["s2", "s2"] }],
        pessoas: [{ nome: "Marcos", texto: "falou da proposta", citacoes: [] }],
      },
      "Resumo de ontem",
      resolver,
      porId,
    );
    assert.match(texto, /^Resumo de ontem\n\nVISÃO GERAL\nDia de reuniões\. \[seg:s1 21\/12 09:00 · Presencial · Eu\]/);
    assert.doesNotMatch(texto, /Inventado|falso|PESSOAS|DECISÕES/);
    assert.match(texto, /• 14:30 — Fechou o orçamento \[seg:s2 /);
    assert.match(texto, /• Mandar a proposta \(quem: Eu, prazo: sexta\) \[seg:s2 [^\]]*\]$/);
    assert.deepEqual(citadas.sort(), ["s1", "s2"]);
  });
});

describe("episódio grande", () => {
  it("mantém a fala inteira e encurta só a tela", async () => {
    const { caberNoLimite } = await import("../src/supervisor.ts");
    const fala = { id: "f", canal: "fala", cabecalho: "h", texto: "a".repeat(30_000) };
    const tela = { id: "t", canal: "tela", cabecalho: "h", texto: "b".repeat(300_000) };
    const r = caberNoLimite([fala, tela], 160_000);
    assert.ok(r.encurtado);
    assert.equal(r.segs[0]!.texto.length, 30_000);
    const total = r.segs.reduce((n, x) => n + x.cabecalho.length + x.texto.length, 0);
    assert.ok(total <= 160_100, `total ${total}`);
    assert.match(r.segs[1]!.texto, /…\[encurtado\]$/);
    assert.equal(caberNoLimite([fala], 160_000).encurtado, false);
  });
});

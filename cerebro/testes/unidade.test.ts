// Testes sem banco e sem modelo: redação, janelas de tempo, peneira, plano pela regra e conferência de citações.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { consultaTexto } from "../src/busca.ts";
import { ehEco, peneiraS2 } from "../src/peneira.ts";
import { conferirCitacoes, rotuloCitacao, type Evidencia } from "../src/perguntar.ts";
import { retencaoPorRegra } from "../src/portao.ts";
import { cnpjValido, cpfValido, luhnValido, redigir } from "../src/redigir.ts";
import { planoPelaRegra } from "../src/rotear.ts";
import { limitesUtc, resolverJanela } from "../src/tempo.ts";
import { duracaoWav, falasDaOpenAI, paraObservacoes } from "../src/transcrever.ts";

const HOJE = new Date("2026-12-14T10:00:00-03:00"); // segunda-feira

describe("redação", () => {
  it("valida dígitos verificadores", () => {
    assert.ok(cpfValido("529.982.247-25"));
    assert.ok(!cpfValido("529.982.247-24"));
    assert.ok(!cpfValido("111.111.111-11"));
    assert.ok(cnpjValido("11.222.333/0001-81"));
    assert.ok(!cnpjValido("11.222.333/0001-82"));
    assert.ok(luhnValido("4111 1111 1111 1111"));
    assert.ok(!luhnValido("4111 1111 1111 1112"));
  });

  it("redige o que tem prova e preserva valores e nomes", () => {
    const r = redigir(
      "João, o CPF é 529.982.247-25, o cartão 4111 1111 1111 1111, o CNPJ 11.222.333/0001-81 e o orçamento fica em 40 mil.",
    );
    assert.equal(
      r.texto,
      "João, o CPF é [CPF], o cartão [CARTAO], o CNPJ [CNPJ] e o orçamento fica em 40 mil.",
    );
    assert.equal(r.total, 3);
  });

  it("não redige número que só parece CPF", () => {
    assert.equal(redigir("pedido 123.456.789-00").texto, "pedido 123.456.789-00");
  });

  it("redige JWT, chaves e PIX", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    assert.equal(redigir(`token ${jwt}`).texto, "token [JWT]");
    assert.equal(redigir("chave sk-ant-api03-abcdefghijklmnopqrstuv").texto, "chave [CHAVE]");
    assert.equal(
      redigir("a chave pix é 123e4567-e89b-42d3-a456-426614174000").texto,
      "a chave pix é [PIX]",
    );
    assert.equal(
      redigir("id do pedido 123e4567-e89b-42d3-a456-426614174000").texto,
      "id do pedido 123e4567-e89b-42d3-a456-426614174000",
    );
  });
});

describe("janela de tempo (America/Sao_Paulo)", () => {
  it("mês passado = mês-calendário anterior", () => {
    assert.deepEqual(resolverJanela("o que o João disse mês passado?", HOJE), {
      de: "2026-11-01",
      ate: "2026-11-30",
      interpretacao: '"mês passado" = novembro de 2026 (mês-calendário)',
    });
  });

  it("dia da semana = o último antes de hoje", () => {
    assert.equal(resolverJanela("como foi terça?", HOJE)?.de, "2026-12-08");
    assert.equal(resolverJanela("reunião de quarta passada", HOJE)?.de, "2026-12-09");
    // numa segunda, "segunda" é a segunda anterior
    assert.equal(resolverJanela("o que fiz na segunda?", HOJE)?.de, "2026-12-07");
  });

  it("semana passada = segunda a domingo anteriores", () => {
    const j = resolverJanela("semana passada", HOJE)!;
    assert.equal(j.de, "2026-12-07");
    assert.equal(j.ate, "2026-12-13");
  });

  it("datas explícitas e relativas", () => {
    assert.equal(resolverJanela("o que houve em 02/12?", HOJE)?.de, "2026-12-02");
    assert.equal(resolverJanela("e em 20/12?", HOJE)?.de, "2025-12-20"); // futuro → ano anterior
    assert.equal(resolverJanela("ontem", HOJE)?.de, "2026-12-13");
    assert.equal(resolverJanela("anteontem", HOJE)?.de, "2026-12-12");
    assert.deepEqual(
      [resolverJanela("desde 18/11", HOJE)?.de, resolverJanela("desde 18/11", HOJE)?.ate],
      ["2026-11-18", "2026-12-14"],
    );
    assert.equal(resolverJanela("últimos 7 dias", HOJE)?.de, "2026-12-08");
  });

  it("mês como assunto não vira janela", () => {
    assert.equal(resolverJanela("bonificação de novembro", HOJE), null);
    assert.equal(resolverJanela("o que fiz em novembro?", HOJE)?.de, "2026-11-01");
  });

  it("limites incluem o último dia inteiro, no fuso de São Paulo", () => {
    const { ini, fim } = limitesUtc({ de: "2026-11-01", ate: "2026-11-30" });
    assert.equal(ini.toISOString(), "2026-11-01T03:00:00.000Z");
    assert.equal(fim.toISOString(), "2026-12-01T03:00:00.000Z");
  });
});

describe("peneira S2 e eco", () => {
  it("barra alucinação do ASR e frase vazia", () => {
    assert.equal(peneiraS2({ canal: "mic", texto: "Legendas pela comunidade Amara.org" }), "alucinacao_asr");
    assert.equal(peneiraS2({ canal: "mic", texto: "ok" }), "poucas_palavras");
    assert.equal(peneiraS2({ canal: "mic", texto: "fechamos em 40 mil", confianca: 0.2 }), "confianca_baixa");
    assert.equal(peneiraS2({ canal: "mic", texto: "fechamos em 40 mil" }), null);
    assert.equal(peneiraS2({ canal: "tela", texto: "ok" }), null);
  });

  it("reconhece eco do loopback no mic", () => {
    assert.ok(ehEco("A gente segura em 40 mil!", "a gente segura em 40 mil"));
    assert.ok(!ehEco("eu acho que não", "a gente segura em 40 mil"));
  });
});

describe("plano pela regra", () => {
  it("extrai entidade, termos e janela", () => {
    const p = planoPelaRegra("O que o João disse sobre o orçamento mês passado?", HOJE);
    assert.equal(p.classe, "entidade_assunto_tempo");
    assert.deepEqual(p.entidades, ["João"]);
    assert.deepEqual(p.termos, ["orçamento"]);
    assert.equal(p.janela?.de, "2026-11-01");
    assert.equal(p.origem, "regra");
  });

  it("junta projeto + nome", () => {
    const p = planoPelaRegra("Qual é o prazo do projeto Z?", HOJE);
    assert.equal(p.classe, "estado_atual");
    assert.deepEqual(p.entidades, ["projeto Z"]);
    assert.deepEqual(p.termos, ["prazo"]);
  });

  it("monta a consulta websearch", () => {
    assert.equal(consultaTexto(["orçamento", "budget", "verba de mídia"]), 'orçamento or budget or "verba de mídia"');
  });
});

describe("portão", () => {
  it("retenção sai da importância por regra fixa", () => {
    assert.equal(retencaoPorRegra({ relevante: false, importancia: 9 }), "descartar");
    assert.equal(retencaoPorRegra({ relevante: true, importancia: 3 }), "resumo");
    assert.equal(retencaoPorRegra({ relevante: true, importancia: 4 }), "integral");
  });
});

describe("conferência de citações (citadasEm)", () => {
  const ev: Evidencia[] = [
    { id: "EP1-1042", dia: "2026-11-18", hora: "10:42", app: "Teams", falante: "João", canal: "fala", cabecalho: "", texto: "" },
  ];

  it("descarta id inventado e frase sem citação", () => {
    const r = conferirCitacoes(
      {
        sem_evidencia: false,
        frases: [
          { texto: "Em 18/11 o João disse que segura em 40 mil.", citacoes: ["EP1-1042", "INVENTADO"] },
          { texto: "Ele também deve ter falado com a agência.", citacoes: [] },
          { texto: "Isso foi decidido em 2025.", citacoes: ["INVENTADO"] },
        ],
      },
      ev,
    );
    assert.equal(r.frases.length, 1);
    assert.equal(r.frases[0]!.citacoes.length, 1);
    assert.equal(r.descartadas, 2);
  });

  it("monta o rótulo da citação a partir do banco", () => {
    assert.equal(rotuloCitacao(ev[0]!), "[seg:EP1-1042 18/11 10:42 · Teams · João]");
  });
});

describe("transcrever (adaptador do ASR)", () => {
  function wav(segundos: number): Buffer {
    const dados = 16000 * 2 * segundos;
    const b = Buffer.alloc(44 + dados);
    b.write("RIFF", 0, "ascii");
    b.writeUInt32LE(36 + dados, 4);
    b.write("WAVEfmt ", 8, "ascii");
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(16000, 24);
    b.writeUInt32LE(32000, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write("data", 36, "ascii");
    b.writeUInt32LE(dados, 40);
    return b;
  }

  it("lê a duração do cabeçalho do WAV", () => {
    assert.equal(duracaoWav(wav(3)), 3);
    assert.throws(() => duracaoWav(Buffer.from("não é áudio nenhum, só texto qualquer aqui dentro!!")));
  });

  it("põe cada fala no horário absoluto, dentro do trecho", () => {
    const meta = {
      id: "0194aaaa-bbbb-7ccc-8ddd-eeeeffff0000",
      canal: "loopback" as const,
      ts_inicio: "2026-12-14T10:00:00.000-03:00",
      ts_fim: "2026-12-14T10:00:20.000-03:00",
      app: "Teams",
      titulo: "Reunião",
      em_chamada: true,
    };
    const obs = paraObservacoes(
      meta,
      [
        { inicioS: 1.5, fimS: 4, texto: " Bom dia, pessoal. ", confianca: 0.93 },
        { inicioS: 5, fimS: 6, texto: "   ", confianca: 0.2 },
        { inicioS: 18, fimS: 25, texto: "Fechado então.", confianca: null },
      ],
      "deepgram/nova-3",
    );
    assert.equal(obs.length, 2);
    assert.equal(obs[0]!.id, `${meta.id}-0`);
    assert.equal(obs[0]!.ts_inicio, "2026-12-14T13:00:01.500Z");
    assert.equal(obs[0]!.texto, "Bom dia, pessoal.");
    assert.equal(obs[1]!.ts_fim, "2026-12-14T13:00:20.000Z", "fim da fala não passa do fim do trecho");
    assert.equal(obs[1]!.falante, null, "sem regra do interlocutor, o ingerir põe 'os outros'");
  });
});

describe("transcrição pela OpenAI", () => {
  it("sem segmentos, o trecho inteiro vira uma fala", () => {
    assert.deepEqual(falasDaOpenAI({ text: "  Fechamos o orçamento em 40 mil. ", usage: { type: "duration", seconds: 12 } }, 12.5), [
      { inicioS: 0, fimS: 12.5, texto: "Fechamos o orçamento em 40 mil.", confianca: null },
    ]);
  });

  it("texto vazio não gera fala", () => {
    assert.deepEqual(falasDaOpenAI({ text: "   " }, 8), []);
  });

  it("com segmentos, usa os horários de cada um", () => {
    const f = falasDaOpenAI(
      { text: "Oi. Tudo bem?", segments: [{ start: 0.4, end: 1.1, text: " Oi." }, { start: 2, end: 3.2, text: "Tudo bem?" }] },
      5,
    );
    assert.equal(f.length, 2);
    assert.equal(f[1]!.inicioS, 2);
    assert.equal(f[0]!.texto, "Oi.");
  });

  it("resposta fora do formato é erro, não fala vazia", () => {
    assert.throws(() => falasDaOpenAI({ erro: "x" }, 5));
  });
});

describe("ingerir: metadados longos", () => {
  it("corta título enorme em vez de recusar o registro", async () => {
    const { ObservacaoEntrada } = await import("../src/ingerir.ts");
    const r = ObservacaoEntrada.parse({
      canal: "tela",
      ts_inicio: "2026-12-14T10:00:00-03:00",
      ts_fim: "2026-12-14T10:00:00-03:00",
      titulo: "x".repeat(900),
      texto: "conteúdo da tela",
    });
    assert.equal(r.titulo!.length, 500);
    assert.ok(r.titulo!.endsWith("…"));
  });
});

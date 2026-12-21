// Dias fabricados para desenvolver e medir (régua). Coerentes entre si, com os dias da semana certos:
//   18/11/2026 qua · 27/11 sex · 01/12 ter · 02/12 qua · 03/12 qui · 09/12 qua · "hoje" = 14/12 seg
// Casos embutidos: eco do mic (±2 s), alucinação do ASR (S2), CPF na tela (redação), vídeo (mídia).
import type { ObservacaoEntrada } from "../../src/ingerir.ts";

type Fala = [hora: string, canal: "mic" | "loopback", falante: string, texto: string];

const ENCHIMENTO = [
  "certo, pode continuar",
  "deixa eu só abrir aqui a pauta",
  "isso, faz sentido",
  "tá, anotei aqui",
  "beleza, vamos para o próximo ponto",
  "entendi, e o restante da equipe já sabe?",
  "sim, a gente conversou ontem rapidamente",
  "perfeito, seguimos assim então",
];

function iso(dia: string, hora: string): string {
  const h = hora.length === 5 ? `${hora}:00` : hora;
  return `${dia}T${h}-03:00`;
}

function maisSegundos(dia: string, hora: string, s: number): string {
  const d = new Date(iso(dia, hora));
  d.setSeconds(d.getSeconds() + s);
  return d.toISOString();
}

/** Reunião: falas-chave + falas de enchimento a cada ~50 s, para não haver silêncio que corte o episódio. */
function reuniao(
  dia: string,
  inicio: string,
  fim: string,
  app: string,
  titulo: string,
  outros: string[],
  falas: Fala[],
): ObservacaoEntrada[] {
  const obs: ObservacaoEntrada[] = [];
  const chave = new Set(falas.map((f) => f[0]));
  let t = new Date(iso(dia, inicio)).getTime();
  const tf = new Date(iso(dia, fim)).getTime();
  let i = 0;
  while (t < tf) {
    const hhmmss = new Date(t - 3 * 3600_000).toISOString().slice(11, 19);
    if (![...chave].some((h) => Math.abs(new Date(iso(dia, h)).getTime() - t) < 40_000)) {
      const deMim = i % 3 === 0;
      obs.push({
        canal: deMim ? "mic" : "loopback",
        falante: deMim ? "Eu" : outros[i % outros.length]!,
        ts_inicio: iso(dia, hhmmss),
        ts_fim: maisSegundos(dia, hhmmss, 6),
        app, titulo, texto: ENCHIMENTO[i % ENCHIMENTO.length]!, confianca: 0.93,
      });
      i++;
    }
    t += 50_000;
  }
  for (const [hora, canal, falante, texto] of falas) {
    obs.push({
      canal, falante, ts_inicio: iso(dia, hora), ts_fim: maisSegundos(dia, hora, 12), app, titulo, texto, confianca: 0.95,
    });
  }
  return obs.sort((a, b) => a.ts_inicio.localeCompare(b.ts_inicio));
}

function tela(dia: string, hora: string, app: string, titulo: string, url: string | null, texto: string): ObservacaoEntrada {
  return { canal: "tela", ts_inicio: iso(dia, hora), ts_fim: maisSegundos(dia, hora, 5), app, titulo, url, texto };
}

export function diasExemplo(): ObservacaoEntrada[] {
  return [
    // 18/11 (qua) — Teams, planejamento de mídia
    ...reuniao("2026-11-18", "10:30", "10:58", "Teams", "Planejamento de mídia", ["João", "Larissa"], [
      ["10:31", "mic", "Eu", "bom dia, vamos fechar o plano de mídia do primeiro trimestre"],
      ["10:33", "loopback", "Larissa", "eu trouxe a planilha com os três cenários de investimento"],
      ["10:42", "loopback", "João", "a gente segura o orçamento de mídia em 40 mil até fechar o Z"],
      ["10:42:01", "mic", "Eu", "a gente segura o orçamento de mídia em 40 mil até fechar o Z"], // eco da caixa de som
      ["10:45", "mic", "Eu", "combinado, então eu aviso a agência hoje à tarde"],
      ["10:50", "loopback", "Larissa", "vou ajustar a planilha e mando até sexta"],
    ]),
    tela("2026-11-18", "11:10", "Outlook", "Para: agência · Orçamento de mídia", null,
      "Oi, pessoal da agência.\nConfirmamos o teto de mídia em 40 mil até o fechamento do projeto Z.\nCPF do responsável pelo contrato: 529.982.247-25"),

    // 27/11 (sex) — ligação com o João
    ...reuniao("2026-11-27", "16:05", "16:14", "WhatsApp", "Ligação: João", ["João"], [
      ["16:06", "mic", "Eu", "João, conseguiu ver a proposta da agência?"],
      ["16:10", "loopback", "João", "vi sim, confirmo os 40 mil de mídia e preciso da planilha revisada da Larissa"],
      ["16:12", "mic", "Eu", "vou cobrar a Larissa ainda hoje"],
    ]),

    // 01/12 (ter) — Teams, projeto Z
    ...reuniao("2026-12-01", "14:30", "14:40", "Teams", "Projeto Z", ["João"], [
      ["14:35", "loopback", "João", "o prazo do projeto Z é 15 de dezembro, sem folga"],
    ]),

    // 02/12 (qua) — vídeo de estudo (tela) e a reunião do orçamento 2027
    tela("2026-12-02", "11:21", "Chrome", "pgvector HNSW explicado - YouTube", "https://www.youtube.com/watch?v=exemplo",
      "pgvector HNSW explicado\nO HNSW cria um grafo em camadas para a busca aproximada de vizinhos\nm e ef_construction controlam a qualidade do índice"),
    tela("2026-12-02", "11:30", "Chrome", "pgvector HNSW explicado - YouTube", "https://www.youtube.com/watch?v=exemplo",
      "pgvector HNSW explicado\nhalfvec guarda o vetor em meia precisão e economiza metade do espaço"),
    ...reuniao("2026-12-02", "14:03", "14:41", "Teams", "Orçamento 2027", ["João", "Larissa"], [
      ["14:05", "mic", "Eu", "vamos revisar o orçamento de 2027 linha por linha"],
      ["14:32", "loopback", "João",
        "a gente segura o orçamento de mídia em 40 mil até fechar o Z; a Larissa manda a planilha revisada até sexta e aí a gente decide o resto"],
      ["14:38", "loopback", "Larissa", "fechado, mando a planilha revisada até sexta"],
    ]),

    // 03/12 (qui) — planilha de bonificação + ligação com o Luis
    tela("2026-12-03", "14:55", "Excel", "Bonificação novembro.xlsx", null,
      "Bonificação novembro\nTime comercial: 8%\nTime de operações: 5%"),
    ...reuniao("2026-12-03", "15:00", "15:12", "WhatsApp", "Ligação: Luis", ["Luis"], [
      ["15:05", "loopback", "Luis", "a bonificação de novembro fica em 8% para o time comercial"],
      ["15:08", "mic", "Eu", "manda a planilha final até segunda que eu aprovo"],
    ]),

    // 09/12 (qua) — Teams, projeto Z: o valor e o prazo mudam
    ...reuniao("2026-12-09", "10:00", "10:20", "Teams", "Projeto Z", ["João"], [
      ["10:05", "loopback", "João", "libera mais 10 mil em janeiro para mídia"],
      ["10:07", "loopback", "João", "o prazo do projeto Z passa para 22 de dezembro"],
    ]),

    // 09/12, noite — o ASR "ouviu" isto no silêncio: a S2 barra
    {
      canal: "mic", falante: "Eu", ts_inicio: "2026-12-09T22:00:00-03:00", ts_fim: "2026-12-09T22:00:20-03:00",
      app: null, titulo: null, texto: "Legendas pela comunidade Amara.org", confianca: 0.5,
    },
  ];
}

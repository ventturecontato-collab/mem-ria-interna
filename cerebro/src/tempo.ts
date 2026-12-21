// Tempo em America/Sao_Paulo e as regras de janela em pt-BR (determinísticas, ditas na resposta):
//   "terça passada" = a última terça antes de hoje · "semana passada" = segunda a domingo anteriores
//   "mês passado"   = o mês-calendário anterior   · ambíguo → a resposta começa com "Considerando …"
import { config } from "./config.ts";

const fmtData = new Intl.DateTimeFormat("en-CA", {
  timeZone: config.fuso, year: "numeric", month: "2-digit", day: "2-digit",
});
const fmtHora = new Intl.DateTimeFormat("pt-BR", {
  timeZone: config.fuso, hour: "2-digit", minute: "2-digit", hour12: false,
});

export const DIAS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"] as const;
export const DIAS_CURTOS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"] as const;
export const MESES = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
] as const;

/** "YYYY-MM-DD" no fuso de São Paulo */
export function dataLocal(d: Date): string {
  return fmtData.format(d);
}

/** "HH:MM" no fuso de São Paulo */
export function horaLocal(d: Date): string {
  return fmtHora.format(d);
}

/** "DD/MM" a partir de "YYYY-MM-DD" */
export function dataBr(dia: string): string {
  return `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
}

function paraUtc(dia: string): Date {
  return new Date(`${dia}T00:00:00Z`);
}

function deUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function somarDias(dia: string, n: number): string {
  const d = paraUtc(dia);
  d.setUTCDate(d.getUTCDate() + n);
  return deUtc(d);
}

/** 0 = domingo … 6 = sábado */
export function diaDaSemana(dia: string): number {
  return paraUtc(dia).getUTCDay();
}

export function diaCurto(dia: string): string {
  return DIAS_CURTOS[diaDaSemana(dia)]!;
}

function ultimoDiaDoMes(ano: number, mes: number): string {
  // mes 1–12
  return deUtc(new Date(Date.UTC(ano, mes, 0)));
}

function doisDigitos(n: number): string {
  return String(n).padStart(2, "0");
}

export function semAcento(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

export type Janela = { de: string; ate: string; interpretacao: string };

/**
 * Resolve a expressão temporal da pergunta. Devolve null quando não há janela explícita.
 * `agora` é o instante da pergunta; o "hoje" é o dia em São Paulo.
 */
export function resolverJanela(pergunta: string, agora: Date): Janela | null {
  const p = semAcento(pergunta);
  const hoje = dataLocal(agora);
  const [anoHoje, mesHoje] = [Number(hoje.slice(0, 4)), Number(hoje.slice(5, 7))];

  // datas explícitas: 02/12, 2/12/2026, "desde 18/11"
  const mData = p.match(/(desde\s+(?:o\s+dia\s+|dia\s+)?)?\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (mData) {
    const dia = Number(mData[2]);
    const mes = Number(mData[3]);
    if (dia >= 1 && dia <= 31 && mes >= 1 && mes <= 12) {
      let ano = mData[4] ? Number(mData[4].length === 2 ? `20${mData[4]}` : mData[4]) : anoHoje;
      let iso = `${ano}-${doisDigitos(mes)}-${doisDigitos(dia)}`;
      if (!mData[4] && iso > hoje) {
        ano -= 1;
        iso = `${ano}-${doisDigitos(mes)}-${doisDigitos(dia)}`;
      }
      if (mData[1]) {
        return { de: iso, ate: hoje, interpretacao: `desde ${dataBr(iso)}/${ano} até hoje (${dataBr(hoje)})` };
      }
      return { de: iso, ate: iso, interpretacao: `${DIAS[diaDaSemana(iso)]}, ${dataBr(iso)}/${ano}` };
    }
  }

  if (/\banteontem\b/.test(p)) {
    const d = somarDias(hoje, -2);
    return { de: d, ate: d, interpretacao: `anteontem = ${DIAS[diaDaSemana(d)]}, ${dataBr(d)}` };
  }
  if (/\bontem\b/.test(p)) {
    const d = somarDias(hoje, -1);
    return { de: d, ate: d, interpretacao: `ontem = ${DIAS[diaDaSemana(d)]}, ${dataBr(d)}` };
  }
  if (/\bhoje\b/.test(p)) {
    return { de: hoje, ate: hoje, interpretacao: `hoje = ${DIAS[diaDaSemana(hoje)]}, ${dataBr(hoje)}` };
  }

  const mUltimos = p.match(/\bultimos\s+(\d{1,3})\s+dias\b/);
  if (mUltimos) {
    const n = Number(mUltimos[1]);
    const de = somarDias(hoje, -(n - 1));
    return { de, ate: hoje, interpretacao: `últimos ${n} dias = ${dataBr(de)} a ${dataBr(hoje)}` };
  }

  const segundaDestaSemana = somarDias(hoje, -((diaDaSemana(hoje) + 6) % 7));
  if (/\b(semana passada|semana anterior|ultima semana)\b/.test(p)) {
    const de = somarDias(segundaDestaSemana, -7);
    const ate = somarDias(segundaDestaSemana, -1);
    return { de, ate, interpretacao: `semana passada = segunda ${dataBr(de)} a domingo ${dataBr(ate)}` };
  }
  if (/\b(esta|nesta|essa|nessa|desta|dessa) semana\b/.test(p)) {
    return { de: segundaDestaSemana, ate: hoje, interpretacao: `esta semana = ${dataBr(segundaDestaSemana)} a ${dataBr(hoje)}` };
  }

  if (/\b(mes passado|mes anterior|ultimo mes)\b/.test(p)) {
    const ano = mesHoje === 1 ? anoHoje - 1 : anoHoje;
    const mes = mesHoje === 1 ? 12 : mesHoje - 1;
    return {
      de: `${ano}-${doisDigitos(mes)}-01`,
      ate: ultimoDiaDoMes(ano, mes),
      interpretacao: `"mês passado" = ${MESES[mes - 1]} de ${ano} (mês-calendário)`,
    };
  }
  if (/\b(este|neste|esse|nesse|deste|desse) mes\b/.test(p)) {
    const de = `${anoHoje}-${doisDigitos(mesHoje)}-01`;
    return { de, ate: hoje, interpretacao: `este mês = ${MESES[mesHoje - 1]} de ${anoHoje}, até hoje` };
  }

  if (/\bano passado\b/.test(p)) {
    const a = anoHoje - 1;
    return { de: `${a}-01-01`, ate: `${a}-12-31`, interpretacao: `ano passado = ${a}` };
  }
  if (/\b(este|neste|esse|nesse|deste|desse) ano\b/.test(p)) {
    return { de: `${anoHoje}-01-01`, ate: hoje, interpretacao: `este ano = ${anoHoje}, até hoje` };
  }

  const mDiaSemana = p.match(/\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/);
  if (mDiaSemana) {
    const alvo = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"].indexOf(mDiaSemana[1]!);
    let recuo = (diaDaSemana(hoje) - alvo + 7) % 7;
    if (recuo === 0) recuo = 7; // "terça" dita numa terça = a terça anterior
    const d = somarDias(hoje, -recuo);
    return { de: d, ate: d, interpretacao: `${DIAS[alvo]} = ${dataBr(d)} (a última ${DIAS[alvo]} antes de hoje)` };
  }

  // só "em novembro", "durante novembro", "no mês de novembro": em "bonificação de novembro" o mês é assunto
  const nomesSemAcento = MESES.map(semAcento);
  const mMes = p.match(
    new RegExp(`\\b(?:em|durante|no mes de|ao longo de)\\s+(${nomesSemAcento.join("|")})(?:\\s+de\\s+(\\d{4}))?\\b`),
  );
  if (mMes) {
    const mes = nomesSemAcento.indexOf(mMes[1]!) + 1;
    let ano = mMes[2] ? Number(mMes[2]) : anoHoje;
    if (!mMes[2] && mes > mesHoje) ano -= 1;
    return {
      de: `${ano}-${doisDigitos(mes)}-01`,
      ate: ultimoDiaDoMes(ano, mes),
      interpretacao: `${MESES[mes - 1]} de ${ano}`,
    };
  }

  return null;
}

/** Converte a janela (dias locais, inclusivos) em instantes [início, fim) para podar partições. */
export function limitesUtc(j: { de: string; ate: string }): { ini: Date; fim: Date } {
  // São Paulo está em UTC−03:00 o ano todo desde 2019 (sem horário de verão)
  return {
    ini: new Date(`${j.de}T00:00:00-03:00`),
    fim: new Date(`${somarDias(j.ate, 1)}T00:00:00-03:00`),
  };
}

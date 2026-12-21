// Entende pedidos de gravação em português: "quero a gravação do dia 18/12 das 15 às 16h", "áudio de ontem à tarde",
// "ouvir hoje das 9h30 às 10h". Devolve { de: Date, ate: Date, rotulo } ou null (aí é uma pergunta normal).
// Só vira pedido de gravação com uma palavra de áudio E um dia ou horário: "o que o João disse ontem?" continua pergunta.
"use strict";
(function (g) {
  const B = "(?<![\\p{L}\\d])"; // começo de palavra (com acentos)
  const E = "(?![\\p{L}\\d])"; // fim de palavra
  const re = (s) => new RegExp(s.replaceAll("\\b<", B).replaceAll("\\b>", E), "iu");
  const GATILHO = re("\\b<(grava[çc][ãa]o|grava[çc][õo]es|gravad[oa]s?|[áa]udios?|ouvir|escutar|reouvir)\\b>");
  const MESES = ["janeiro", "fevereiro", "mar[çc]o", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const RE_MES = re(`\\b<(\\d{1,2})\\s+de\\s+(${MESES.join("|")})(?:\\s+de\\s+(\\d{4}))?`);
  const H = "(\\d{1,2})(?:\\s*[:h]\\s*(\\d{2}))?\\s*(?:h(?:oras?|rs?)?\\b>)?";
  const ATE = "\\s*(?:às|as|a|até|ate|e|-|–)\\s*";
  const RE_FAIXA = re(`\\b<(?:das?|de|entre)\\s+${H}${ATE}${H}`);
  const RE_FAIXA_H = re(`\\b<(\\d{1,2})(?:[:h](\\d{2}))?\\s*h${ATE}${H}`);
  const RE_UMA = re(`\\b<(?:às|as|por volta das?|perto das?)\\s+${H}`);

  const dia0 = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const doisDig = (n) => String(n).padStart(2, "0");
  const hm = (d) => `${doisDig(d.getHours())}:${doisDig(d.getMinutes())}`;

  function acharDia(t, agora) {
    const hoje = dia0(agora);
    const somar = (n) => new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() + n);
    const ano = (y) => (y ? (y.length === 2 ? 2000 + Number(y) : Number(y)) : null);
    // sem ano: o dia mais recente que não está no futuro
    const montar = (d, m, y) => {
      const a = ano(y);
      let r = new Date(a ?? hoje.getFullYear(), m - 1, d);
      if (!a && r > hoje) r = new Date(hoje.getFullYear() - 1, m - 1, d);
      return r.getDate() === d && r.getMonth() === m - 1 ? r : null;
    };
    let m;
    if ((m = t.match(re("\\b<anteontem\\b>")))) return { dia: somar(-2), trecho: m[0] };
    if ((m = t.match(re("\\b<ontem\\b>")))) return { dia: somar(-1), trecho: m[0] };
    if ((m = t.match(re("\\b<hoje\\b>")))) return { dia: hoje, trecho: m[0] };
    if ((m = t.match(RE_MES))) {
      const mes = MESES.findIndex((x) => new RegExp(`^${x}$`, "i").test(m[2])) + 1;
      return { dia: montar(Number(m[1]), mes, m[3]), trecho: m[0] };
    }
    // "dia 18/12", "dia 18:12" (o ":" aqui é de data), "dia 18"
    if ((m = t.match(/\bdia\s+(\d{1,2})(?:\s*[/:.\-]\s*(\d{1,2})(?:\s*[/.\-]\s*(\d{2,4}))?)?/i)))
      return { dia: montar(Number(m[1]), m[2] ? Number(m[2]) : hoje.getMonth() + 1, m[3]), trecho: m[0] };
    if ((m = t.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})(?:\s*\/\s*(\d{2,4}))?\b/))) return { dia: montar(Number(m[1]), Number(m[2]), m[3]), trecho: m[0] };
    return null;
  }

  function acharHoras(t) {
    let m;
    const ok = (h, min) => h <= 24 && (min ?? 0) < 60;
    if ((m = t.match(RE_FAIXA) ?? t.match(RE_FAIXA_H))) {
      const [h1, m1, h2, m2] = [Number(m[1]), Number(m[2] ?? 0), Number(m[3]), Number(m[4] ?? 0)];
      if (!ok(h1, m1) || !ok(h2, m2)) return null;
      let fim = h2 * 60 + m2;
      const ini = h1 * 60 + m1;
      if (fim <= ini && h2 < 12) fim += 12 * 60; // "das 11 às 1" = 11h às 13h
      if (fim <= ini) return null;
      return { ini, fim };
    }
    if ((m = t.match(RE_UMA))) {
      const [h, min] = [Number(m[1]), Number(m[2] ?? 0)];
      if (!ok(h, min)) return null;
      return { ini: h * 60 + min, fim: h * 60 + min + 60 }; // "às 15h" = das 15 às 16
    }
    if (re("\\b<(de|pela)\\s+manh[ãa]\\b>").test(t)) return { ini: 6 * 60, fim: 12 * 60 };
    if (re("\\b<(à|a)\\s+tarde\\b>").test(t)) return { ini: 12 * 60, fim: 18 * 60 };
    if (re("\\b<(à|a)\\s+noite\\b>").test(t)) return { ini: 18 * 60, fim: 24 * 60 };
    return null;
  }

  g.pedidoDeGravacao = function (texto, agora = new Date()) {
    if (!GATILHO.test(texto)) return null;
    const d = acharDia(texto, agora);
    // o dia sai do texto antes de procurar horas ("dia 18:12" não é 18h12)
    const resto = d ? texto.replace(d.trecho, " ") : texto;
    const h = acharHoras(resto);
    if (!d && !h) return null;
    if (d && !d.dia) return null;
    const base = d ? d.dia : dia0(agora);
    const { ini, fim } = h ?? { ini: 0, fim: 24 * 60 };
    const de = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, ini);
    const ate = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, fim);
    const dataTxt = `${doisDig(de.getDate())}/${doisDig(de.getMonth() + 1)}`;
    const rotulo = h ? `${dataTxt}, ${hm(de)}–${fim === 24 * 60 ? "24:00" : hm(ate)}` : `${dataTxt} (dia inteiro)`;
    return { de, ate, rotulo };
  };
  g.rotuloPeriodo = function (de, ate) {
    return `${doisDig(de.getDate())}/${doisDig(de.getMonth() + 1)}, ${hm(de)}–${hm(ate)}`;
  };
})(typeof window !== "undefined" ? window : globalThis);

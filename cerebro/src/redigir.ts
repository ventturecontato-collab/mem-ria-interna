// Redação no servidor, antes de gravar o L0 e antes de qualquer modelo.
// (O PC também redige o texto de tela; a fala só vira texto depois do ASR, então ela é redigida aqui.)
// Só marca o que tem prova: CPF/CNPJ com dígito verificador, cartão com Luhn, JWT, chaves com prefixo
// conhecido e PIX (BR Code ou chave aleatória perto da palavra "pix"). Nomes e valores ("40 mil") ficam.

export type Redacao = { texto: string; total: number; tipos: string[] };

function digitos(s: string): number[] {
  return [...s.replace(/\D/g, "")].map(Number);
}

export function cpfValido(s: string): boolean {
  const d = digitos(s);
  if (d.length !== 11 || d.every((x) => x === d[0])) return false;
  for (const n of [9, 10]) {
    let soma = 0;
    for (let i = 0; i < n; i++) soma += d[i]! * (n + 1 - i);
    const dv = ((soma * 10) % 11) % 10;
    if (dv !== d[n]) return false;
  }
  return true;
}

export function cnpjValido(s: string): boolean {
  const d = digitos(s);
  if (d.length !== 14 || d.every((x) => x === d[0])) return false;
  const pesos1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const pesos2 = [6, ...pesos1];
  for (const [n, pesos] of [[12, pesos1], [13, pesos2]] as const) {
    let soma = 0;
    for (let i = 0; i < n; i++) soma += d[i]! * pesos[i]!;
    const resto = soma % 11;
    const dv = resto < 2 ? 0 : 11 - resto;
    if (dv !== d[n]) return false;
  }
  return true;
}

export function luhnValido(s: string): boolean {
  const d = digitos(s);
  if (d.length < 13 || d.length > 19) return false;
  let soma = 0;
  for (let i = 0; i < d.length; i++) {
    let x = d[d.length - 1 - i]!;
    if (i % 2 === 1) {
      x *= 2;
      if (x > 9) x -= 9;
    }
    soma += x;
  }
  return soma % 10 === 0;
}

type Regra = { tipo: string; re: RegExp; valida?: (m: string, texto: string, pos: number) => boolean };

const REGRAS: Regra[] = [
  // PIX "copia e cola" (BR Code)
  { tipo: "PIX", re: /000201\S*br\.gov\.bcb\.pix\S*/gi },
  { tipo: "JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    tipo: "CHAVE",
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|pa-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
  },
  { tipo: "CNPJ", re: /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, valida: (m) => cnpjValido(m) },
  { tipo: "CPF", re: /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, valida: (m) => cpfValido(m) },
  { tipo: "CARTAO", re: /\b(?:\d[ -]?){12,18}\d\b/g, valida: (m) => luhnValido(m) },
  // chave PIX aleatória (UUID) só quando a palavra "pix" está por perto
  {
    tipo: "PIX",
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    valida: (_m, texto, pos) => /pix/i.test(texto.slice(Math.max(0, pos - 40), pos + 80)),
  },
];

export function redigir(texto: string | null | undefined): Redacao {
  if (!texto) return { texto: texto ?? "", total: 0, tipos: [] };
  let saida = texto;
  let total = 0;
  const tipos = new Set<string>();
  for (const regra of REGRAS) {
    saida = saida.replace(regra.re, (m: string, ...resto: unknown[]) => {
      const pos = resto.find((x) => typeof x === "number") as number;
      const fonte = resto.find((x) => typeof x === "string" && (x as string).length >= m.length) as string;
      if (regra.valida && !regra.valida(m, fonte ?? saida, pos ?? 0)) return m;
      total++;
      tipos.add(regra.tipo);
      return `[${regra.tipo}]`;
    });
  }
  return { texto: saida, total, tipos: [...tipos] };
}

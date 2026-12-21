// ULID: 48 bits de tempo + 80 bits aleatórios, em Crockford base32 (ordenável pelo tempo).
import { randomBytes } from "node:crypto";

const ALFABETO = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(quando: Date | number = Date.now()): string {
  let t = typeof quando === "number" ? quando : quando.getTime();
  let tempo = "";
  for (let i = 0; i < 10; i++) {
    tempo = ALFABETO[t % 32] + tempo;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let aleatorio = "";
  for (let i = 0; i < 16; i++) {
    aleatorio = ALFABETO[Number(bits & 31n)] + aleatorio;
    bits >>= 5n;
  }
  return tempo + aleatorio;
}

// Pergunta pela linha de comando.
// Uso: npm run perguntar -- "o que o João disse sobre o orçamento mês passado?"
//      npm run perguntar -- --agora 2026-12-14T10:00:00-03:00 "…"   (fixa o "hoje", útil com os dias de exemplo)
import { config } from "../src/config.ts";
import { pool } from "../src/db.ts";
import { perguntar } from "../src/perguntar.ts";

const args = process.argv.slice(2);
let agora: Date | undefined;
const i = args.indexOf("--agora");
if (i >= 0) {
  agora = new Date(args[i + 1]!);
  args.splice(i, 2);
}
const pergunta = args.join(" ").trim();
if (!pergunta) {
  console.error('uso: npm run perguntar -- "sua pergunta"');
  process.exit(1);
}
const r = await perguntar(config.usuarioId, pergunta, { agora });
console.log(r.buscouPor);
console.log(`\n${r.texto}\n`);
console.log(`${r.evidencias.length} evidência(s) · ${r.ms} ms · US$ ${r.usd.toFixed(4)}`);
await pool.end();

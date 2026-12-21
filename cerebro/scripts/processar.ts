// Processa a fila até esvaziar (sem subir o servidor).
// Uso: npm run processar
import { pool } from "../src/db.ts";
import { drenarFila } from "../src/trabalhador.ts";

const n = await drenarFila();
console.log(`${n} trabalho(s) processado(s)`);
await pool.end();

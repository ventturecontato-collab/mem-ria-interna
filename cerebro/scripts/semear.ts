// Carrega os dias de exemplo pela mesma rota da captura (ingerir) e processa a fila.
// Uso: npm run semear            (acrescenta; reentregar é idempotente)
//      npm run semear -- --zerar (SÓ DESENVOLVIMENTO: esvazia as tabelas com o usuário administrador)
import pg from "pg";
import { config } from "../src/config.ts";
import { comUsuario, pool } from "../src/db.ts";
import { ingerir } from "../src/ingerir.ts";
import { drenarFila } from "../src/trabalhador.ts";
import { diasExemplo } from "./dados/dias-exemplo.ts";

if (process.argv.includes("--zerar")) {
  const admin = new pg.Client({ connectionString: config.databaseAdminUrl });
  await admin.connect();
  await admin.query("truncate observacoes, obs_pendentes, segmentos, episodios, fila, memoria_uso, lacuna, uso_modelo");
  await admin.end();
  console.log("tabelas esvaziadas (desenvolvimento)");
}

// ids estáveis por observação: semear de novo não duplica
const obs = diasExemplo().map((o, i) => ({ ...o, id: o.id ?? `EXEMPLO-${String(i).padStart(4, "0")}-${o.ts_inicio.slice(0, 10)}` }));
const r = await ingerir(config.usuarioId, obs);
console.log(`ingestão: ${r.gravadas}/${r.recebidas} gravadas, ${r.filtradas} barradas na S2, ${r.redacoes} redações`);
const n = await drenarFila();
console.log(`fila: ${n} trabalhos processados`);

const resumo = await comUsuario(config.usuarioId, (c) => c.query(
  `select (select count(*) from observacoes)::int as l0,
          (select count(*) from episodios)::int as episodios,
          (select count(*) from segmentos)::int as segmentos,
          (select count(*) from segmentos where embedding is not null)::int as com_vetor,
          (select count(*) from obs_pendentes)::int as pendentes`,
));
console.log(resumo.rows[0]);
await pool.end();

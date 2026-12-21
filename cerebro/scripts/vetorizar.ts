// Vetoriza no próprio PC (BGE-M3) os segmentos que estão sem vetor ou com vetor de outro modelo.
// Na primeira vez baixa os modelos (uns 2,2 GB). Os segmentos novos já são vetorizados pela fila do cérebro.
// Uso: npm run vetorizar
import { config } from "../src/config.ts";
import { comUsuario, pool } from "../src/db.ts";
import { indexar } from "../src/trabalhador.ts";
import { garantirModelos } from "../src/vetores.ts";

garantirModelos();

const userId = config.usuarioId;
const inicio = Date.now();
const ids = await comUsuario(userId, async (c) => {
  // vetores de outro modelo (ex.: Voyage) vivem em outro espaço: não se comparam com os do BGE-M3
  const r = await c.query(
    `update segmentos set embedding = null, modelo_embedding = null, dims = null
      where embedding is not null and modelo_embedding is distinct from $1`,
    [config.modeloEmbedding],
  );
  if (r.rowCount) console.log(`${r.rowCount} vetor(es) de outro modelo apagado(s)`);
  const p = await c.query(`select id from segmentos where embedding is null order by ts_inicio`);
  return p.rows.map((x: { id: string }) => x.id);
});
console.log(`${ids.length} segmento(s) para vetorizar`);

const BLOCO = 64;
let feitos = 0;
for (let i = 0; i < ids.length; i += BLOCO) {
  feitos += await indexar(userId, ids.slice(i, i + BLOCO));
  const s = (Date.now() - inicio) / 1000;
  console.log(`  ${feitos}/${ids.length} · ${s.toFixed(0)} s`);
}
console.log(`pronto: ${feitos} vetorizado(s) em ${((Date.now() - inicio) / 1000).toFixed(0)} s`);
await pool.end();

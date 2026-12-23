// Conexão com o Postgres. Toda operação de dados roda "como a pessoa":
// a transação define request.jwt.claim.sub, e o RLS (user_id = auth.uid()) faz o resto.
import pg from "pg";
import { config } from "./config.ts";

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export type Cliente = pg.PoolClient;

export async function comUsuario<T>(userId: string, fn: (c: Cliente) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function enfileirar(
  c: Cliente,
  userId: string,
  tipo: "segmentar" | "indexar" | "portao" | "resumir",
  carga: Record<string, unknown> = {},
  atrasoS = 0,
): Promise<void> {
  // "segmentar" é por pessoa: não empilha se já houver um esperando
  if (tipo === "segmentar") {
    const { rowCount } = await c.query(
      "select 1 from fila where user_id = $1 and tipo = 'segmentar' and tentativas = 0 limit 1",
      [userId],
    );
    if (rowCount) return;
  }
  await c.query(
    "insert into fila (user_id, tipo, carga, disponivel_em) values ($1, $2, $3, now() + make_interval(secs => $4))",
    [userId, tipo, JSON.stringify(carga), atrasoS],
  );
}

export function vetorSql(v: number[]): string {
  return `[${v.join(",")}]`;
}

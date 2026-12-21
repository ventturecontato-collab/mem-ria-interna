// Cria o banco "memoria", o papel "memoria_app", aplica db/*.sql em ordem e cadastra a pessoa do .env.
// Uso: npm run migrar
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { RAIZ } from "../src/config.ts";

process.loadEnvFile(join(RAIZ, ".env"));
const adminUrl = process.env.DATABASE_ADMIN_URL!;
const senhaApp = process.env.PG_APP_PASSWORD!;
const usuarioId = process.env.MEMORIA_USUARIO_ID!;

// 1. banco e papel (conectando no banco "postgres")
const urlServidor = new URL(adminUrl);
urlServidor.pathname = "/postgres";
const servidor = new pg.Client({ connectionString: urlServidor.toString() });
await servidor.connect();
const { rowCount: temBanco } = await servidor.query("select 1 from pg_database where datname = 'memoria'");
if (!temBanco) {
  await servidor.query("create database memoria encoding 'UTF8' template template0");
  console.log("banco memoria criado");
}
const { rowCount: temPapel } = await servidor.query("select 1 from pg_roles where rolname = 'memoria_app'");
const senhaLiteral = (await servidor.query("select quote_literal($1) as s", [senhaApp])).rows[0].s as string;
if (!temPapel) {
  await servidor.query(`create role memoria_app login nobypassrls password ${senhaLiteral}`);
  console.log("papel memoria_app criado");
} else {
  await servidor.query(`alter role memoria_app with login nobypassrls password ${senhaLiteral}`);
}
await servidor.end();

// 2. migrações
const db = new pg.Client({ connectionString: adminUrl });
await db.connect();
await db.query("create table if not exists _migracoes (nome text primary key, aplicada_em timestamptz default now())");
const aplicadas = new Set((await db.query("select nome from _migracoes")).rows.map((r) => r.nome as string));
const pasta = join(RAIZ, "db");
for (const nome of readdirSync(pasta).filter((f) => f.endsWith(".sql")).sort()) {
  if (aplicadas.has(nome)) continue;
  const sql = readFileSync(join(pasta, nome), "utf8");
  try {
    await db.query("begin");
    await db.query(sql);
    await db.query("insert into _migracoes (nome) values ($1)", [nome]);
    await db.query("commit");
    console.log(`aplicada: ${nome}`);
  } catch (e) {
    await db.query("rollback");
    console.error(`falhou: ${nome}`);
    throw e;
  }
}

// 3. a pessoa (um usuário no MVP)
await db.query("insert into auth.users (id) values ($1) on conflict do nothing", [usuarioId]);
const versao = (await db.query("select extversion from pg_extension where extname = 'vector'")).rows[0]?.extversion;
console.log(`ok · pgvector ${versao} · pessoa ${usuarioId.slice(0, 8)}…`);
await db.end();

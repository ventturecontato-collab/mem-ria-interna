// Testes contra o Postgres local: RLS entre pessoas, L0 imutável, "nunca DELETE", eco e janela.
// Cria uma segunda pessoa só para o teste. Roda sem modelo (MEMORIA_SEM_MODELO=1).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";

process.env.MEMORIA_SEM_MODELO = "1";
const { config } = await import("../src/config.ts");
const { comUsuario, pool } = await import("../src/db.ts");
const { ingerir } = await import("../src/ingerir.ts");
const { segmentar } = await import("../src/segmentar.ts");
const { perguntar } = await import("../src/perguntar.ts");

const outra = randomUUID();
const admin = new pg.Client({ connectionString: config.databaseAdminUrl });

before(async () => {
  await admin.connect();
  await admin.query("insert into auth.users (id, email) values ($1, 'teste@local')", [outra]);
});

after(async () => {
  // limpeza do teste (administrador; a aplicação não tem DELETE)
  for (const t of ["segmentos", "episodios", "observacoes", "obs_pendentes", "fila", "memoria_uso", "lacuna"]) {
    await admin.query(`delete from ${t} where user_id = $1`, [outra]);
  }
  await admin.query("delete from auth.users where id = $1", [outra]);
  await admin.end();
  await pool.end();
});

describe("banco", () => {
  it("segmenta, tira o eco e isola por pessoa (RLS)", async () => {
    const base = "2026-10-05T09:00";
    await ingerir(outra, [
      { canal: "loopback", falante: "Marta", ts_inicio: `${base}:00-03:00`, ts_fim: `${base}:08-03:00`, app: "Meet", texto: "o contrato da Acme renova em março" },
      { canal: "mic", falante: "Eu", ts_inicio: `${base}:01-03:00`, ts_fim: `${base}:09-03:00`, app: "Meet", texto: "o contrato da Acme renova em março" },
      { canal: "mic", falante: "Eu", ts_inicio: `${base}:30-03:00`, ts_fim: `${base}:38-03:00`, app: "Meet", texto: "certo, eu aviso o jurídico" },
    ]);
    const r = await segmentar(outra, new Date("2026-10-05T12:00:00-03:00"));
    assert.equal(r.segmentosNovos.length, 1);
    assert.equal(r.episodiosFechados.length, 1);

    const minha = await comUsuario(outra, (c) => c.query("select texto, falantes from segmentos"));
    assert.equal(minha.rows.length, 1);
    const texto = minha.rows[0].texto as string;
    assert.equal(texto.split("\n").length, 2, "o eco do mic não pode virar uma terceira linha");
    assert.match(texto, /Marta: o contrato da Acme/);

    const dono = await comUsuario(config.usuarioId, (c) => c.query("select count(*)::int n from segmentos where texto like '%Acme%'"));
    assert.equal(dono.rows[0].n, 0, "a pessoa principal não pode ver segmentos de outra");
    const semContexto = await pool.query("select count(*)::int n from segmentos");
    assert.equal(semContexto.rows[0].n, 0, "sem auth.uid() o RLS não deixa ver nada");
  });

  it("L0 é imutável e a memória não tem DELETE para a aplicação", async () => {
    await assert.rejects(
      comUsuario(outra, (c) => c.query("update observacoes set texto = 'x'")),
      /permission denied|permissão negada/,
    );
    await assert.rejects(
      comUsuario(outra, (c) => c.query("delete from segmentos")),
      /permission denied|permissão negada/,
    );
  });

  it("a janela filtra pelo dia em São Paulo, incluindo o último dia", async () => {
    // 31/10 23:30 em SP = 01/11 02:30 UTC: tem que contar como outubro
    await ingerir(outra, [
      { canal: "loopback", falante: "Marta", ts_inicio: "2026-10-31T23:30:00-03:00", ts_fim: "2026-10-31T23:30:10-03:00", app: "Meet", texto: "a renovação da Acme ficou para abril" },
    ]);
    await segmentar(outra, new Date("2026-11-02T12:00:00-03:00"));
    const r = await perguntar(outra, "o que a Marta disse sobre a Acme em outubro?", {
      agora: new Date("2026-12-14T10:00:00-03:00"),
      semModelo: true,
    });
    assert.equal(r.plano.janela?.de, "2026-10-01");
    const dias = r.evidencias.map((e) => e.dia);
    assert.ok(dias.includes("2026-10-31"), `31/10 deveria estar na janela de outubro: ${dias.join(", ")}`);
    assert.ok(dias.every((d) => d.startsWith("2026-10")));
  });
});

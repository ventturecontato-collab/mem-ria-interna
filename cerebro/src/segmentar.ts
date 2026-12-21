// S1 · episódios e segmentos, por regra (no Supabase: job da fila pgmq).
//
// Episódio:  a fala define o episódio; fecha depois de GAP s sem fala (desenho: 60–120 s).
//            Texto de tela durante a conversa entra no mesmo episódio.
//            Sem fala, a tela forma episódios próprios, cortados por troca de app ou GAP sem eventos.
// Segmento:  até SEGMENTO_MAX s, separado em "fala" e "tela", com cabeçalho de contexto determinístico.
//            Um segmento é gravado assim que fecha (5 min) ou quando o episódio fecha: a busca não espera
//            o episódio inteiro (correção do "pesquisável ≤ 10 min" para reuniões longas).
import { config } from "./config.ts";
import { comUsuario, enfileirar, type Cliente } from "./db.ts";
import { ulid } from "./ids.ts";
import { ehEco } from "./peneira.ts";
import { dataLocal, diaCurto, horaLocal, semAcento } from "./tempo.ts";

type Obs = {
  id: string;
  ts_inicio: Date;
  ts_fim: Date;
  canal: "mic" | "loopback" | "tela";
  falante: string | null;
  app: string | null;
  titulo: string | null;
  url: string | null;
  texto: string;
};

type Grupo = {
  id: string;
  existe: boolean;
  ts_inicio: Date;
  ts_fim: Date;
  ultimoAudio: Date | null;
  temFala: boolean;
  app: string | null;
  titulo: string | null;
  participantes: string[];
  obs: Obs[];
  fechar: boolean;
};

type SegmentoNovo = {
  canal: "fala" | "tela";
  obs: Obs[];
};

export type ResultadoSegmentacao = { episodiosFechados: string[]; segmentosNovos: string[] };

const FALANTES_GENERICOS = new Set(["eu", "os outros", "outra pessoa", "ambiente"]);

function maisTarde(a: Date | null, b: Date): Date {
  return !a || b > a ? b : a;
}

function adicionarParticipante(g: Grupo, nome: string | null): void {
  if (nome && !g.participantes.includes(nome)) g.participantes.push(nome);
}

export async function segmentar(userId: string, agora = new Date()): Promise<ResultadoSegmentacao> {
  return comUsuario(userId, async (c) => {
    const trava = await c.query("select pg_try_advisory_xact_lock(hashtext('segmentar:' || $1)) as ok", [userId]);
    if (!trava.rows[0].ok) return { episodiosFechados: [], segmentosNovos: [] };

    const pendentes: Obs[] = (
      await c.query(
        `select o.id, o.ts_inicio, o.ts_fim, o.canal, o.falante, o.app, o.titulo, o.url, o.texto
           from obs_pendentes p
           join observacoes o on o.id = p.obs_id and o.ts_inicio = p.ts_inicio
          where p.user_id = $1
          order by o.ts_inicio, o.id`,
        [userId],
      )
    ).rows;

    const abertoLinha = (
      await c.query(
        `select id, ts_inicio, ts_fim, ultimo_audio, tem_fala, app, titulo, participantes
           from episodios where user_id = $1 and not fechado order by ts_fim desc limit 1`,
        [userId],
      )
    ).rows[0];

    const gapMs = config.gapEpisodioS * 1000;
    const grupos: Grupo[] = [];
    let atual: Grupo | null = null;
    if (abertoLinha) {
      atual = {
        id: abertoLinha.id,
        existe: true,
        ts_inicio: abertoLinha.ts_inicio,
        ts_fim: abertoLinha.ts_fim,
        ultimoAudio: abertoLinha.ultimo_audio,
        temFala: abertoLinha.tem_fala,
        app: abertoLinha.app,
        titulo: abertoLinha.titulo,
        participantes: abertoLinha.participantes ?? [],
        obs: [],
        fechar: false,
      };
      grupos.push(atual);
    }

    for (const o of pendentes) {
      const audio = o.canal !== "tela";
      let novo = !atual;
      if (atual) {
        if (audio) {
          novo = !atual.temFala || o.ts_inicio.getTime() - atual.ultimoAudio!.getTime() > gapMs;
        } else if (atual.temFala) {
          novo = o.ts_inicio.getTime() - atual.ultimoAudio!.getTime() > gapMs;
        } else {
          const mesmaJanela = (o.app ?? "") === (atual.app ?? "") && (o.titulo ?? "") === (atual.titulo ?? "");
          const limite = mesmaJanela ? Math.max(gapMs, config.gapTelaS * 1000) : gapMs;
          novo = o.ts_inicio.getTime() - atual.ts_fim.getTime() > limite || (o.app ?? "") !== (atual.app ?? "");
        }
      }
      if (novo) {
        atual = {
          id: ulid(o.ts_inicio),
          existe: false,
          ts_inicio: o.ts_inicio,
          ts_fim: o.ts_fim,
          ultimoAudio: null,
          temFala: false,
          app: o.app,
          titulo: o.titulo,
          participantes: [],
          obs: [],
          fechar: false,
        };
        grupos.push(atual);
      }
      const g = atual!;
      g.obs.push(o);
      g.ts_fim = maisTarde(g.ts_fim, o.ts_fim);
      if (!g.app && o.app) g.app = o.app;
      if (!g.titulo && o.titulo) g.titulo = o.titulo;
      if (audio) {
        g.temFala = true;
        g.ultimoAudio = maisTarde(g.ultimoAudio, o.ts_fim);
        // a fala do mic tem dono pela regra do interlocutor ("Eu" / "outra pessoa"); sem rótulo, é "Eu"
        adicionarParticipante(g, o.falante ?? (o.canal === "mic" ? "Eu" : null));
      }
    }

    // Um grupo fecha se veio outro depois dele, ou se o silêncio já passou do GAP
    grupos.forEach((g, i) => {
      const ultimo = g.temFala ? g.ultimoAudio! : g.ts_fim;
      const limite = g.temFala ? gapMs : Math.max(gapMs, config.gapTelaS * 1000);
      g.fechar = i < grupos.length - 1 || agora.getTime() - ultimo.getTime() > limite;
    });

    const episodiosFechados: string[] = [];
    const segmentosNovos: string[] = [];
    const consumidas: Obs[] = [];

    for (const g of grupos) {
      if (g.participantes.includes("os outros") && g.participantes.length > 2) {
        g.participantes = g.participantes.filter((p) => p !== "os outros");
      }
      await gravarEpisodio(c, userId, g);
      const segs = montarSegmentos(g, agora);
      for (const s of segs) {
        const id = await gravarSegmento(c, userId, g, s);
        segmentosNovos.push(id);
        consumidas.push(...s.obs);
      }
      // ecos descartados também saem da fila
      consumidas.push(...g.obs.filter((o) => (o as Obs & { eco?: boolean }).eco));
      if (g.fechar) episodiosFechados.push(g.id);
    }

    if (consumidas.length) {
      await c.query(
        `delete from obs_pendentes p using unnest($1::text[], $2::timestamptz[]) as x(id, ts)
          where p.obs_id = x.id and p.ts_inicio = x.ts`,
        [consumidas.map((o) => o.id), consumidas.map((o) => o.ts_inicio)],
      );
    }
    if (segmentosNovos.length) await enfileirar(c, userId, "indexar", { segmentos: segmentosNovos });
    for (const ep of episodiosFechados) await enfileirar(c, userId, "portao", { episodio: ep });
    return { episodiosFechados, segmentosNovos };
  });
}

async function gravarEpisodio(c: Cliente, userId: string, g: Grupo): Promise<void> {
  if (g.existe) {
    await c.query(
      `update episodios
          set ts_fim = greatest(ts_fim, $2), ultimo_audio = $3, tem_fala = $4, participantes = $5,
              app = coalesce(app, $6), titulo = coalesce(titulo, $7), fechado = $8
        where id = $1`,
      [g.id, g.ts_fim, g.ultimoAudio, g.temFala, g.participantes, g.app, g.titulo, g.fechar],
    );
  } else {
    await c.query(
      `insert into episodios (id, user_id, ts_inicio, ts_fim, ultimo_audio, tem_fala, app, titulo, participantes, fechado)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [g.id, userId, g.ts_inicio, g.ts_fim, g.ultimoAudio, g.temFala, g.app, g.titulo, g.participantes, g.fechar],
    );
    g.existe = true;
  }
}

/** Corta as observações do grupo em segmentos de fala e de tela. O último só sai se estiver completo. */
function montarSegmentos(g: Grupo, agora: Date): SegmentoNovo[] {
  const maxMs = config.segmentoMaxS * 1000;
  const fala = g.obs.filter((o) => o.canal !== "tela");
  const tela = g.obs.filter((o) => o.canal === "tela");

  // eco: frase do mic igual a uma do loopback em ±2 s → fica só a do loopback (quem falou de verdade)
  const loop = fala.filter((o) => o.canal === "loopback");
  const falaSemEco = fala.filter((o) => {
    if (o.canal !== "mic") return true;
    const eco = loop.some(
      (l) => Math.abs(l.ts_inicio.getTime() - o.ts_inicio.getTime()) <= config.ecoJanelaMs && ehEco(o.texto, l.texto),
    );
    if (eco) (o as Obs & { eco?: boolean }).eco = true;
    return !eco;
  });

  const saida: SegmentoNovo[] = [];
  const cortar = (lista: Obs[], canal: "fala" | "tela", mesmaJanela: (a: Obs, b: Obs) => boolean) => {
    let atual: Obs[] = [];
    for (const o of lista) {
      const ini = atual[0];
      if (ini && (o.ts_fim.getTime() - ini.ts_inicio.getTime() > maxMs || !mesmaJanela(ini, o))) {
        saida.push({ canal, obs: atual });
        atual = [];
      }
      atual.push(o);
    }
    if (atual.length) {
      const ini = atual[0]!;
      const completo = g.fechar || agora.getTime() - ini.ts_inicio.getTime() > maxMs;
      if (completo) saida.push({ canal, obs: atual });
    }
  };
  cortar(falaSemEco, "fala", () => true);
  cortar(tela, "tela", (a, b) => (a.app ?? "") === (b.app ?? "") && (a.titulo ?? "") === (b.titulo ?? ""));
  return saida;
}

async function gravarSegmento(c: Cliente, userId: string, g: Grupo, s: SegmentoNovo): Promise<string> {
  const ini = s.obs[0]!.ts_inicio;
  const fim = s.obs.reduce((m, o) => maisTarde(m, o.ts_fim), s.obs[0]!.ts_fim);
  await c.query("select garantir_particao('segmentos', $1)", [ini]);

  // id: episódio + hora local (como no desenho: 01KDQ7…-1432); sufixo se repetir
  const base = `${g.id}-${horaLocal(ini).replace(":", "")}`;
  const existentes = new Set(
    (await c.query("select id from segmentos where episodio_id = $1 and id like $2", [g.id, `${base}%`])).rows.map(
      (r) => r.id as string,
    ),
  );
  let id = base;
  for (let n = 2; existentes.has(id); n++) id = `${base}-${n}`;

  let texto: string;
  let falantes: string[] = [];
  let falante: string | null = null;
  const primeiro = s.obs[0]!;
  if (s.canal === "fala") {
    texto = s.obs.map((o) => `${horaLocal(o.ts_inicio)} ${o.falante ?? "?"}: ${o.texto.trim()}`).join("\n");
    const peso = new Map<string, number>();
    for (const o of s.obs) {
      const f = o.falante ?? "?";
      peso.set(f, (peso.get(f) ?? 0) + o.texto.length);
    }
    falantes = [...peso.keys()];
    falante = [...peso.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  } else {
    const vistas = new Set<string>();
    const linhas: string[] = [];
    for (const o of s.obs) {
      const novas = o.texto
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !vistas.has(l));
      novas.forEach((l) => vistas.add(l));
      if (novas.length) linhas.push(`${horaLocal(o.ts_inicio)} ${novas.join("\n")}`);
    }
    texto = linhas.join("\n");
  }

  const dia = dataLocal(g.ts_inicio);
  const app = s.canal === "tela" ? primeiro.app : g.app;
  const titulo = s.canal === "tela" ? primeiro.titulo : g.titulo;
  const pessoas = g.participantes.length ? g.participantes.join(", ") : "Eu";
  const cabecalho =
    `[${dia} ${diaCurto(dia)} · ${app ?? "?"}${titulo ? ` · "${titulo}"` : ""} · ${pessoas}]\n` +
    `[seg ${id} · ${horaLocal(ini)}–${horaLocal(fim)} · ` +
    (s.canal === "fala" ? `falante ${falante} · fala]` : `tela${primeiro.url ? ` · ${primeiro.url}` : ""}]`);

  // menções: participantes nomeados que aparecem no CONTEÚDO (o rótulo "João:" da linha não conta)
  const textoNorm = semAcento(s.obs.map((o) => o.texto).join("\n"));
  const mencoes = g.participantes.filter(
    (p) => !FALANTES_GENERICOS.has(p.toLowerCase()) && new RegExp(`\\b${escapeRegex(semAcento(p))}\\b`).test(textoNorm),
  );

  await c.query(
    `insert into segmentos
       (id, episodio_id, user_id, ts_inicio, ts_fim, canal, falante, falantes, mencoes, app, titulo, url, cabecalho, texto, obs_ids)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      id, g.id, userId, ini, fim, s.canal, falante, falantes, mencoes, app, titulo,
      s.canal === "tela" ? primeiro.url : null, cabecalho, texto, s.obs.map((o) => o.id),
    ],
  );
  return id;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Servidor local (no Supabase: as Edge Functions). Escuta só em 127.0.0.1 e exige o token do .env.
//   GET  /health              → banco, fila e pendências
//   POST /ingerir             → { observacoes: [...] }  (texto de tela que o daemon de captura manda)
//   POST /transcrever         → WAV no corpo + x-memoria-meta (base64 de JSON): fala → ASR → ingerir
//   POST /perguntar           → { pergunta }            (busca sempre por POST: a pergunta não vai para logs de URL)
//   GET  /segmentos/:id       → o trecho citado inteiro (abrir conta como "aberta")
//   GET  /hoje?dia=AAAA-MM-DD → episódios do dia, na ordem da importância (aba Hoje)
//   GET  /falas?de=ISO&ate=ISO → o que foi dito no período, com o id do trecho de áudio (ouvir a gravação)
//   GET  /painel?de=AAAA-MM-DD&ate=AAAA-MM-DD → números do período: quem falou, fala por hora/dia, apps, assuntos
//   GET  /agenda?mes=AAAA-MM  → dias do mês com conversas, fala e se já há resumo do dia (aba Agenda)
//   GET  /resumo-dia?dia=AAAA-MM-DD → o resumo do dia já feito, sem gerar nada (null se ainda não existe)
//   ("resumo de ontem" também chega pelo /perguntar: quem responde é o supervisor, src/supervisor.ts)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { config } from "./config.ts";
import { comUsuario, pool } from "./db.ts";
import { ingerir, LoteEntrada } from "./ingerir.ts";
import { agendaDoMes, painel, periodoValido } from "./painel.ts";
import { resumoGuardado } from "./supervisor.ts";
import { perguntar } from "./perguntar.ts";
import { MetaTrecho, SemProvedor, transcrever } from "./transcrever.ts";
import { dataLocal } from "./tempo.ts";
import { iniciarTrabalhador } from "./trabalhador.ts";
import { aquecer } from "./vetores.ts";

const LIMITE_CORPO = 20 * 1024 * 1024;

function responder(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(corpo));
}

function autorizado(req: IncomingMessage): boolean {
  const recebido = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const esperado = Buffer.from(config.token);
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}

async function lerCorpo(req: IncomingMessage): Promise<Buffer> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > LIMITE_CORPO) throw new ErroHttp(413, "corpo grande demais");
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes);
}

async function lerJson(req: IncomingMessage): Promise<unknown> {
  const corpo = await lerCorpo(req);
  try {
    return JSON.parse(corpo.toString("utf8") || "{}");
  } catch {
    throw new ErroHttp(400, "JSON inválido");
  }
}

class ErroHttp extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

const PedidoPergunta = z.object({ pergunta: z.string().min(3).max(2000), agora: z.iso.datetime({ offset: true }).optional() });

const servidor = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const r = await pool.query(
        "select (select count(*) from fila)::int as fila, (select count(*) from obs_pendentes)::int as pendentes",
      );
      return responder(res, 200, { ok: true, ...r.rows[0] });
    }
    if (!autorizado(req)) return responder(res, 401, { erro: "token inválido" });
    const userId = config.usuarioId;

    if (req.method === "POST" && url.pathname === "/ingerir") {
      const lote = LoteEntrada.safeParse(await lerJson(req));
      if (!lote.success) return responder(res, 400, { erro: z.prettifyError(lote.error) });
      return responder(res, 200, await ingerir(userId, lote.data.observacoes));
    }

    if (req.method === "POST" && url.pathname === "/transcrever") {
      let metaBruta: unknown;
      try {
        metaBruta = JSON.parse(Buffer.from(String(req.headers["x-memoria-meta"] ?? ""), "base64").toString("utf8"));
      } catch {
        return responder(res, 400, { erro: "x-memoria-meta inválido (base64 de JSON)" });
      }
      const meta = MetaTrecho.safeParse(metaBruta);
      if (!meta.success) return responder(res, 400, { erro: z.prettifyError(meta.error) });
      const wav = await lerCorpo(req);
      try {
        return responder(res, 200, await transcrever(userId, meta.data, wav));
      } catch (e) {
        if (e instanceof SemProvedor) return responder(res, 503, { erro: `sem ASR: ${e.message}` });
        if ((e as Error).message.includes("WAV")) return responder(res, 400, { erro: (e as Error).message });
        throw e;
      }
    }

    if (req.method === "POST" && url.pathname === "/perguntar") {
      const p = PedidoPergunta.safeParse(await lerJson(req));
      if (!p.success) return responder(res, 400, { erro: z.prettifyError(p.error) });
      const r = await perguntar(userId, p.data.pergunta, { agora: p.data.agora ? new Date(p.data.agora) : undefined });
      return responder(res, 200, {
        resposta: r.texto,
        buscou_por: r.buscouPor,
        sem_evidencia: r.semEvidencia,
        citacoes: r.frases.flatMap((f) => f.citacoes.map((e) => e.id)),
        evidencias: r.evidencias.map(({ cabecalho: _c, ...e }) => e),
        usd: Number(r.usd.toFixed(4)),
        ms: r.ms,
      });
    }

    const mSeg = url.pathname.match(/^\/segmentos\/([\w-]+)$/);
    if (req.method === "GET" && mSeg) {
      const seg = await comUsuario(userId, async (c) => {
        const r = await c.query(
          `select id, episodio_id, ts_inicio, ts_fim, canal, falante, app, titulo, url, cabecalho, texto, retencao
             from segmentos where id = $1`,
          [mSeg[1]],
        );
        if (r.rows.length) {
          await c.query(
            `update memoria_uso set abertas = abertas + 1
              where id = (select id from memoria_uso where user_id = $1 order by id desc limit 1)`,
            [userId],
          );
        }
        return r.rows[0];
      });
      return seg ? responder(res, 200, seg) : responder(res, 404, { erro: "segmento não encontrado" });
    }

    if (req.method === "GET" && url.pathname === "/hoje") {
      const dia = url.searchParams.get("dia") ?? dataLocal(new Date());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return responder(res, 400, { erro: "dia inválido" });
      const eps = await comUsuario(userId, async (c) =>
        (
          await c.query(
            `select id, ts_inicio, ts_fim, app, titulo, categoria, participantes, assuntos, importancia, retencao
               from episodios where dia_local = $1 and retencao <> 'descartar'
              order by coalesce(importancia, 0) desc, ts_inicio`,
            [dia],
          )
        ).rows,
      );
      return responder(res, 200, { dia, episodios: eps });
    }

    if (req.method === "GET" && url.pathname === "/falas") {
      // o que foi dito num período (para ouvir a gravação com o texto ao lado); de/ate em ISO 8601
      const de = new Date(url.searchParams.get("de") ?? "");
      const ate = new Date(url.searchParams.get("ate") ?? "");
      if (Number.isNaN(de.getTime()) || Number.isNaN(ate.getTime()) || ate <= de) return responder(res, 400, { erro: "período inválido" });
      if (ate.getTime() - de.getTime() > 31 * 24 * 3600 * 1000) return responder(res, 400, { erro: "período longo demais (máximo 31 dias)" });
      const falas = await comUsuario(userId, async (c) =>
        (
          await c.query(
            `select id, ts_inicio, ts_fim, canal, falante, app, texto, meta->>'trecho' as trecho
               from observacoes
              where canal in ('mic', 'loopback') and ts_inicio < $2 and ts_fim > $1
              order by ts_inicio
              limit 5000`,
            [de.toISOString(), ate.toISOString()],
          )
        ).rows,
      );
      return responder(res, 200, { de: de.toISOString(), ate: ate.toISOString(), falas });
    }

    if (req.method === "GET" && url.pathname === "/painel") {
      const hoje = dataLocal(new Date());
      const de = url.searchParams.get("de") ?? hoje;
      const ate = url.searchParams.get("ate") ?? de;
      const erro = periodoValido(de, ate);
      if (erro) return responder(res, 400, { erro });
      return responder(res, 200, await painel(userId, de, ate));
    }

    if (req.method === "GET" && url.pathname === "/agenda") {
      const mes = url.searchParams.get("mes") ?? dataLocal(new Date()).slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return responder(res, 400, { erro: "mês inválido" });
      return responder(res, 200, { mes, dias: await agendaDoMes(userId, mes) });
    }

    if (req.method === "GET" && url.pathname === "/resumo-dia") {
      const dia = url.searchParams.get("dia") ?? "";
      if (periodoValido(dia, dia)) return responder(res, 400, { erro: "dia inválido" });
      return responder(res, 200, { dia, resumo: await resumoGuardado(userId, dia) });
    }

    return responder(res, 404, { erro: "rota não encontrada" });
  } catch (e) {
    const status = e instanceof ErroHttp ? e.status : 500;
    console.error(`[servidor] ${req.method} ${url.pathname}: ${(e as Error).message}`);
    return responder(res, status, { erro: status === 500 ? "erro interno" : (e as Error).message });
  }
});

servidor.listen(config.porta, "127.0.0.1", () => {
  console.log(`cérebro ouvindo em http://127.0.0.1:${config.porta}`);
  aquecer();
});
const pararTrabalhador = iniciarTrabalhador();

for (const sinal of ["SIGINT", "SIGTERM"] as const) {
  process.on(sinal, () => {
    pararTrabalhador();
    servidor.close(() => void pool.end().then(() => process.exit(0)));
  });
}

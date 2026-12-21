//! Gravações: o áudio de cada trecho que vai para a transcrição também fica no PC, por `dias_gravacao` dias
//! (padrão 7), para o dono reouvir um período ("a gravação de 18/12 das 15 às 16h").
//!
//! %LOCALAPPDATA%\MemoriaAmbiente\gravacoes\AAAA-MM-DD\<id>.wav (16 kHz mono) + gravacoes.db (índice por horário).
//! O <id> é o mesmo do trecho mandado ao cérebro (observacoes.meta.trecho), o que liga o áudio ao texto.
//! Fica só no PC (fora do OneDrive); nada disto sobe.

use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Local, TimeZone, Utc};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use crate::config::pasta_dados;
use crate::vad::TAXA;

/// silêncio maior que isso entre dois trechos vira só `PAUSA_MS` no áudio do período
const PAUSA_MAX_MS: i64 = 1500;
const PAUSA_MS: i64 = 1000;

pub fn pasta() -> PathBuf {
    pasta_dados().join("gravacoes")
}

static CONEXAO: Mutex<Option<Connection>> = Mutex::new(None);
static ULTIMA_LIMPEZA: Mutex<Option<Instant>> = Mutex::new(None);

fn com_banco<T>(f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let mut g = CONEXAO.lock().unwrap();
    if g.is_none() {
        std::fs::create_dir_all(pasta())?;
        let c = Connection::open(pasta().join("gravacoes.db"))?;
        c.execute_batch(
            "pragma journal_mode = wal;
             create table if not exists gravacoes (
               id text primary key,
               canal text not null,          -- mic | loopback
               inicio_ms integer not null,   -- UTC, ms
               fim_ms integer not null,
               interlocutor text,            -- Eu, nome, outra pessoa, os outros…
               app text,
               arquivo text not null         -- relativo à pasta de gravações
             );
             create index if not exists gravacoes_inicio on gravacoes (inicio_ms);",
        )?;
        *g = Some(c);
    }
    f(g.as_ref().unwrap())
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Gravacao {
    pub id: String,
    pub canal: String,
    pub inicio: DateTime<Utc>,
    pub fim: DateTime<Utc>,
    pub interlocutor: Option<String>,
    pub app: Option<String>,
    #[serde(skip)]
    pub arquivo: String,
}

/// Guarda o WAV de um trecho que foi para a transcrição. `dias` = por quanto tempo (0 = não guarda).
#[allow(clippy::too_many_arguments)]
pub fn guardar(id: &str, canal: &str, inicio: DateTime<Utc>, fim: DateTime<Utc>, interlocutor: Option<&str>, app: &str, wav: &[u8], dias: u32) -> Result<()> {
    if dias == 0 {
        return Ok(());
    }
    let dia = inicio.with_timezone(&Local).format("%Y-%m-%d").to_string();
    let arquivo = format!("{dia}/{id}.wav");
    std::fs::create_dir_all(pasta().join(&dia))?;
    std::fs::write(pasta().join(&arquivo), wav)?;
    com_banco(|c| {
        c.execute(
            "insert or replace into gravacoes (id, canal, inicio_ms, fim_ms, interlocutor, app, arquivo) values (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, canal, inicio.timestamp_millis(), fim.timestamp_millis(), interlocutor, app, arquivo],
        )?;
        Ok(())
    })?;
    // limpeza dos antigos: na primeira gravação e depois uma vez por hora
    let mut u = ULTIMA_LIMPEZA.lock().unwrap();
    if u.is_none_or(|t| t.elapsed().as_secs() >= 3600) {
        *u = Some(Instant::now());
        drop(u);
        match limpar(dias) {
            Ok(0) => {}
            Ok(n) => log::info!("[gravações] {n} trecho(s) com mais de {dias} dia(s) apagados"),
            Err(e) => log::warn!("[gravações] limpeza falhou: {e:#}"),
        }
    }
    Ok(())
}

fn ler_linhas(c: &Connection, sql: &str, p: impl rusqlite::Params) -> Result<Vec<Gravacao>> {
    let mut st = c.prepare(sql)?;
    let ms = |v: i64| Utc.timestamp_millis_opt(v).single().unwrap_or_default();
    let linhas = st
        .query_map(p, |r| {
            Ok(Gravacao {
                id: r.get(0)?,
                canal: r.get(1)?,
                inicio: ms(r.get(2)?),
                fim: ms(r.get(3)?),
                interlocutor: r.get(4)?,
                app: r.get(5)?,
                arquivo: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(linhas)
}

/// Trechos que tocam o período [de, ate), em ordem de início.
pub fn periodo(de: DateTime<Utc>, ate: DateTime<Utc>) -> Result<Vec<Gravacao>> {
    com_banco(|c| {
        ler_linhas(
            c,
            "select id, canal, inicio_ms, fim_ms, interlocutor, app, arquivo from gravacoes
              where inicio_ms < ?2 and fim_ms > ?1 order by inicio_ms, canal",
            params![de.timestamp_millis(), ate.timestamp_millis()],
        )
    })
}

/// Quando começou a gravação mais antiga ainda guardada (para dizer "o áudio existe a partir de…").
pub fn mais_antiga() -> Option<DateTime<Utc>> {
    com_banco(|c| Ok(c.query_row("select min(inicio_ms) from gravacoes", [], |r| r.get::<_, Option<i64>>(0))?))
        .ok()
        .flatten()
        .and_then(|v| Utc.timestamp_millis_opt(v).single())
}

/// Onde cada trecho começa no áudio do período (ms) e a duração total: trechos que se sobrepõem (microfone e
/// chamada ao mesmo tempo) ficam juntos; silêncios maiores que 1,5 s viram 1 s.
pub fn disposicao(trechos: &[(i64, i64)]) -> (Vec<i64>, i64) {
    let mut pos = Vec::with_capacity(trechos.len());
    let (mut cursor, mut fim_bloco, mut deslocamento) = (0i64, i64::MIN, 0i64);
    for &(ini, fim) in trechos {
        if fim_bloco == i64::MIN {
            deslocamento = ini;
        } else if ini > fim_bloco {
            let vazio = ini - fim_bloco;
            let pausa = if vazio > PAUSA_MAX_MS { PAUSA_MS } else { vazio };
            deslocamento = ini - (cursor + pausa);
        }
        let p = ini - deslocamento;
        pos.push(p);
        cursor = cursor.max(p + (fim - ini));
        fim_bloco = fim_bloco.max(fim);
    }
    (pos, cursor)
}

fn ler_amostras(g: &Gravacao) -> Result<Vec<i16>> {
    let caminho = pasta().join(&g.arquivo);
    let mut r = hound::WavReader::open(&caminho).with_context(|| format!("áudio sumiu: {}", g.arquivo))?;
    Ok(r.samples::<i16>().filter_map(|s| s.ok()).collect())
}

/// O áudio do período num WAV só (microfone e chamada misturados, silêncios longos encurtados), e onde cada
/// trecho começa nele (segundos).
pub fn audio_do_periodo(de: DateTime<Utc>, ate: DateTime<Utc>) -> Result<(Vec<u8>, Vec<(String, f64)>)> {
    let gs = periodo(de, ate)?;
    anyhow::ensure!(!gs.is_empty(), "não há áudio guardado nesse período");
    let (pos, total_ms) = disposicao(&gs.iter().map(|g| (g.inicio.timestamp_millis(), g.fim.timestamp_millis())).collect::<Vec<_>>());
    let por_ms = TAXA as i64 / 1000;
    let mut mix: Vec<i32> = vec![0; (total_ms * por_ms) as usize];
    let mut marcas = vec![];
    for (g, &p) in gs.iter().zip(&pos) {
        let a = ler_amostras(g)?;
        let ini = (p * por_ms) as usize;
        if mix.len() < ini + a.len() {
            mix.resize(ini + a.len(), 0);
        }
        for (m, s) in mix[ini..ini + a.len()].iter_mut().zip(&a) {
            *m += *s as i32;
        }
        marcas.push((g.id.clone(), p as f64 / 1000.0));
    }
    let amostras: Vec<f32> = mix.iter().map(|&v| v.clamp(i16::MIN as i32, i16::MAX as i32) as f32 / i16::MAX as f32).collect();
    Ok((crate::cortador::para_wav(&amostras)?, marcas))
}

/// O WAV de um trecho só.
pub fn audio_do_trecho(id: &str) -> Result<Vec<u8>> {
    let g = com_banco(|c| ler_linhas(c, "select id, canal, inicio_ms, fim_ms, interlocutor, app, arquivo from gravacoes where id = ?1", params![id]))?
        .pop()
        .context("trecho não encontrado")?;
    Ok(std::fs::read(pasta().join(&g.arquivo))?)
}

fn apagar_linhas(gs: &[Gravacao]) -> Result<usize> {
    com_banco(|c| {
        for g in gs {
            c.execute("delete from gravacoes where id = ?1", params![g.id])?;
        }
        Ok(())
    })?;
    for g in gs {
        let _ = std::fs::remove_file(pasta().join(&g.arquivo));
    }
    // pastas de dia que ficaram vazias
    if let Ok(dias) = std::fs::read_dir(pasta()) {
        for d in dias.flatten().filter(|d| d.path().is_dir()) {
            if std::fs::read_dir(d.path()).is_ok_and(|mut x| x.next().is_none()) {
                let _ = std::fs::remove_dir(d.path());
            }
        }
    }
    Ok(gs.len())
}

/// Apaga o áudio guardado de um período (o texto transcrito continua no cérebro).
pub fn apagar_periodo(de: DateTime<Utc>, ate: DateTime<Utc>) -> Result<usize> {
    let gs = periodo(de, ate)?;
    let n = apagar_linhas(&gs)?;
    log::info!("[gravações] {n} trecho(s) apagados a pedido");
    Ok(n)
}

/// Apaga o que tem mais de `dias` dias.
pub fn limpar(dias: u32) -> Result<usize> {
    let limite = (Utc::now() - Duration::days(dias as i64)).timestamp_millis();
    let gs = com_banco(|c| ler_linhas(c, "select id, canal, inicio_ms, fim_ms, interlocutor, app, arquivo from gravacoes where fim_ms < ?1", params![limite]))?;
    apagar_linhas(&gs)
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn silencios_longos_encurtam_e_sobreposicoes_ficam_juntas() {
        // 0–5 s; 5,5–8 s (pausa de 0,5 s mantida); 60–70 s (pausa de 52 s vira 1 s);
        // 62–65 s (chamada ao mesmo tempo: fica sobre o anterior)
        let (pos, total) = disposicao(&[(0, 5000), (5500, 8000), (60_000, 70_000), (62_000, 65_000)]);
        assert_eq!(pos, [0, 5500, 9000, 11_000]);
        assert_eq!(total, 19_000);
        let (pos, total) = disposicao(&[(1_000_000, 1_003_000)]);
        assert_eq!((pos, total), (vec![0], 3000));
        assert_eq!(disposicao(&[]), (vec![], 0));
    }
}

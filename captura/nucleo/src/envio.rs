//! Envio: esvazia a fila durável para o cérebro.
//! Áudio → POST /transcrever (WAV no corpo, metadados no cabeçalho x-memoria-meta em base64).
//! Tela  → POST /ingerir {"observacoes":[…]}.
//! 2xx conclui; erro de rede, 5xx, 401 e 503 reagendam; 400/413/422 descartam (não adianta repetir).

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use base64::Engine;
use reqwest::StatusCode;
use reqwest::blocking::Client;

use crate::estado::Estado;
use crate::fila::{Fila, Item, Tipo};

pub enum Resultado {
    Ok,
    Repetir(String),
    Descartar(String),
}

pub fn cliente() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(90))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .expect("cliente http")
}

pub fn enviar(cliente: &Client, servidor: &str, token: &str, item: &Item) -> Resultado {
    let servidor = servidor.trim_end_matches('/');
    let req = match item.tipo {
        Tipo::Audio => cliente
            .post(format!("{servidor}/transcrever"))
            .header("content-type", "audio/wav")
            .header("x-memoria-meta", base64::engine::general_purpose::STANDARD.encode(item.meta.as_bytes()))
            .body(item.corpo.clone()),
        Tipo::Observacoes => cliente
            .post(format!("{servidor}/ingerir"))
            .header("content-type", "application/json")
            .body(format!("{{\"observacoes\":[{}]}}", item.meta)),
    };
    match req.bearer_auth(token).send() {
        Err(e) => Resultado::Repetir(format!("cérebro fora do ar ({servidor}): {}", sem_url(e))),
        Ok(r) => {
            let s = r.status();
            let corpo: String = r.text().unwrap_or_default().chars().take(300).collect();
            if s.is_success() {
                Resultado::Ok
            } else if s == StatusCode::UNAUTHORIZED {
                Resultado::Repetir("token recusado pelo cérebro (confira MEMORIA_TOKEN)".into())
            } else if matches!(s, StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE | StatusCode::UNPROCESSABLE_ENTITY) {
                Resultado::Descartar(format!("{s}: {corpo}"))
            } else {
                Resultado::Repetir(format!("{s}: {corpo}"))
            }
        }
    }
}

fn sem_url(e: reqwest::Error) -> String {
    if e.is_connect() {
        "conexão recusada".into()
    } else if e.is_timeout() {
        "tempo esgotado".into()
    } else {
        e.without_url().to_string()
    }
}

pub fn rodar(estado: Arc<Estado>, fila: Arc<Fila>) {
    let cliente = cliente();
    // falha passageira já mostrada no painel: some quando o mesmo tipo de item volta a passar
    let mut passageiro: Option<(Tipo, String)> = None;
    let mut ultimo_expurgo = Instant::now() - Duration::from_secs(120);
    while !estado.deve_parar() {
        let cfg = estado.cfg();
        if ultimo_expurgo.elapsed() > Duration::from_secs(60) {
            ultimo_expurgo = Instant::now();
            match fila.expurgar_audio_antigo(cfg.audio_espera_max_min) {
                Ok(n) if n > 0 => {
                    estado.descartados.fetch_add(n as u64, Ordering::Relaxed);
                    estado.registrar_erro(format!(
                        "{n} trecho(s) de áudio descartados: o cérebro ficou fora mais de {} min",
                        cfg.audio_espera_max_min
                    ));
                }
                Ok(_) => {}
                Err(e) => log::warn!("expurgo: {e}"),
            }
        }
        let item = match fila.proximo() {
            Ok(Some(i)) => i,
            Ok(None) => {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            Err(e) => {
                estado.registrar_erro(format!("fila: {e}"));
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        let token = cfg.token.clone();
        if token.is_empty() {
            estado.registrar_erro("sem token: defina MEMORIA_TOKEN (o mesmo do cérebro)");
            std::thread::sleep(Duration::from_secs(5));
            continue;
        }
        match enviar(&cliente, &cfg.servidor, &token, &item) {
            Resultado::Ok => {
                let _ = fila.concluir(item.id);
                estado.enviados.fetch_add(1, Ordering::Relaxed);
                if passageiro.as_ref().is_some_and(|(tipo, _)| *tipo == item.tipo) {
                    if let Some((_, msg)) = passageiro.take() {
                        estado.limpar_erro(&msg);
                    }
                }
                log::debug!("enviado #{} ({:?})", item.id, item.tipo);
            }
            Resultado::Descartar(motivo) => {
                let _ = fila.concluir(item.id);
                estado.descartados.fetch_add(1, Ordering::Relaxed);
                estado.registrar_erro(format!("cérebro recusou #{} ({:?}): {motivo}", item.id, item.tipo));
            }
            Resultado::Repetir(motivo) => {
                let _ = fila.adiar(item.id, item.tentativas);
                if item.tentativas == 0 || item.tentativas % 5 == 0 {
                    estado.registrar_erro(motivo.clone());
                    passageiro = Some((item.tipo, motivo));
                }
                std::thread::sleep(Duration::from_millis(300));
            }
        }
    }
}

//! Ouvir: dois canais, nunca misturados. Mic = "Eu"; áudio do sistema (loopback) = "os outros".
//! WASAPI compartilhado, convertido pelo Windows para 16 kHz mono float; VAD Silero; trechos de 15–60 s.
//!
//! Política enquanto a regra do interlocutor não existe:
//!   mic      → sai só em chamada (modo "so_em_chamada", padrão) ou sempre (modo "sempre")
//!   loopback → sai só em chamada; mídia (YouTube, Spotify) não é transcrita
//! Áudio que não sai é descartado aqui mesmo: nunca é gravado em disco.

use anyhow::{Context, Result};
use chrono::{DateTime, Duration as Dur, Local, Utc};
use serde_json::json;
use std::sync::{Arc, mpsc};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use wasapi::{DeviceEnumerator, Direction, Role, SampleType, StreamMode, WaveFormat};

use crate::config::{ModoMic, caminho_modelo_vad};
use crate::cortador::{Cortador, Trecho, para_wav};
use crate::estado::Estado;
use crate::fila::{Fila, Tipo};
use crate::vad::{self, JANELA, TAXA};
use crate::{desconhecidas, voz};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Canal {
    Mic,
    Sistema,
}

impl Canal {
    pub fn nome(self) -> &'static str {
        match self {
            Canal::Mic => "mic",
            Canal::Sistema => "loopback",
        }
    }
}

fn ligado(estado: &Estado, canal: Canal) -> bool {
    let c = estado.cfg();
    estado.capturando()
        && match canal {
            Canal::Mic => c.mic_ativo,
            Canal::Sistema => c.sistema_ativo,
        }
}

struct Aberto {
    cliente: wasapi::AudioClient,
    captura: wasapi::AudioCaptureClient,
    evento: wasapi::Handle,
    dispositivo: String,
    id: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Microfone {
    pub id: String,
    pub nome: String,
    /// é o padrão de comunicações do Windows
    pub padrao: bool,
}

fn listar_microfones() -> Result<Vec<Microfone>> {
    let en = DeviceEnumerator::new()?;
    let padrao = en
        .get_default_device_for_role(Direction::Capture, Role::Communications)
        .ok()
        .and_then(|d| d.get_id().ok());
    let mut lista = vec![];
    for d in &en.get_device_collection(Direction::Capture)? {
        let d = d?;
        let id = d.get_id()?;
        lista.push(Microfone {
            nome: d.get_friendlyname().unwrap_or_else(|_| "microfone sem nome".into()),
            padrao: padrao.as_deref() == Some(id.as_str()),
            id,
        });
    }
    Ok(lista)
}

/// Microfones ativos agora. Roda numa thread própria (COM em MTA), então pode ser chamada de qualquer lugar,
/// inclusive da thread da interface.
pub fn microfones() -> Result<Vec<Microfone>> {
    std::thread::spawn(|| {
        let _ = wasapi::initialize_mta();
        listar_microfones()
    })
    .join()
    .map_err(|_| anyhow::anyhow!("a listagem de microfones falhou"))?
}

/// O dispositivo que o canal deve usar agora: o microfone escolhido, se estiver conectado; senão, o padrão.
fn dispositivo_desejado(en: &DeviceEnumerator, canal: Canal, preferido: Option<&str>) -> Result<wasapi::Device> {
    match canal {
        Canal::Mic => {
            if let Some(id) = preferido {
                for d in &en.get_device_collection(Direction::Capture)? {
                    let d = d?;
                    if d.get_id().ok().as_deref() == Some(id) {
                        return Ok(d);
                    }
                }
            }
            Ok(en.get_default_device_for_role(Direction::Capture, Role::Communications)?)
        }
        Canal::Sistema => Ok(en.get_default_device_for_role(Direction::Render, Role::Console)?),
    }
}

fn abrir(canal: Canal, preferido: Option<&str>) -> Result<Aberto> {
    let en = DeviceEnumerator::new()?;
    let dispositivo = dispositivo_desejado(&en, canal, preferido)?;
    let nome = dispositivo.get_friendlyname().unwrap_or_default();
    let id = dispositivo.get_id().unwrap_or_default();
    let mut cliente = dispositivo.get_iaudioclient()?;
    let formato = WaveFormat::new(32, 32, SampleType::Float, TAXA, 1, None);
    let (padrao, _) = cliente.get_device_period()?;
    let modo = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: padrao * 4 };
    // loopback = dispositivo de saída aberto na direção de captura
    cliente
        .initialize_client(&formato, Direction::Capture, modo, None)
        .with_context(|| format!("abrir {} ({nome})", canal.nome()))?;
    let evento = cliente.set_get_eventhandle()?;
    let captura = cliente.get_audiocaptureclient()?;
    cliente.start_stream()?;
    Ok(Aberto { cliente, captura, evento, dispositivo: nome, id })
}

fn id_desejado(canal: Canal, preferido: Option<&str>) -> Option<String> {
    let en = DeviceEnumerator::new().ok()?;
    dispositivo_desejado(&en, canal, preferido).ok()?.get_id().ok()
}

/// Thread de um canal: abre, lê, reabre se o dispositivo mudar ou cair (watchdog).
pub fn rodar(canal: Canal, estado: Arc<Estado>, fila: Arc<Fila>) {
    let _ = wasapi::initialize_mta();
    let mut vad = vad::criar(&caminho_modelo_vad());
    log::info!("[{}] VAD: {}", canal.nome(), vad.nome());
    let mut cortador = Cortador::novo(estado.cfg().limiar_vad);
    let mut chamada_no_trecho = false;
    // o mic manda os trechos para a thread de voz (regra do interlocutor); ela termina quando este canal termina
    let mut voz_thread = None;
    let mic_tx = (canal == Canal::Mic).then(|| {
        let (tx, rx) = mpsc::channel();
        let (e, f) = (estado.clone(), fila.clone());
        voz_thread = Some(std::thread::Builder::new().name("voz".into()).spawn(move || processar_mic(rx, e, f)).expect("thread voz"));
        tx
    });

    while !estado.deve_parar() {
        if !ligado(&estado, canal) {
            if let Some(t) = cortador.lacuna() {
                emitir(canal, t, &estado, &fila, mic_tx.as_ref(), chamada_no_trecho, "");
            }
            chamada_no_trecho = false;
            std::thread::sleep(Duration::from_millis(500));
            continue;
        }
        let preferido = if canal == Canal::Mic { estado.cfg().dispositivo_mic } else { None };
        let aberto = match abrir(canal, preferido.as_deref()) {
            Ok(a) => a,
            Err(e) => {
                estado.registrar_erro(format!("[{}] {e:#}", canal.nome()));
                std::thread::sleep(Duration::from_secs(5));
                continue;
            }
        };
        log::info!("[{}] gravando de \"{}\"", canal.nome(), aberto.dispositivo);
        if canal == Canal::Mic {
            *estado.mic_aberto.lock().unwrap() = Some(aberto.dispositivo.clone());
            if preferido.is_some() && preferido.as_deref() != Some(aberto.id.as_str()) {
                estado.registrar_erro("o microfone escolhido não está conectado: usando o padrão do Windows até ele voltar");
            }
        }
        vad.reiniciar();

        // relógio do canal: hora da amostra n = t0 + n/16000, reancorado após lacunas
        let mut t0: DateTime<Utc> = Utc::now();
        let mut n: usize = 0;
        let mut pendente: Vec<f32> = Vec::with_capacity(JANELA * 4);
        let mut bytes = std::collections::VecDeque::<u8>::new();
        let mut ultima_checagem = Instant::now();

        loop {
            if estado.deve_parar() || !ligado(&estado, canal) {
                break;
            }
            if canal == Canal::Mic && estado.cfg().dispositivo_mic != preferido {
                log::info!("[mic] microfone escolhido mudou: reabrindo");
                break;
            }
            if ultima_checagem.elapsed() > Duration::from_secs(5) {
                ultima_checagem = Instant::now();
                if id_desejado(canal, preferido.as_deref()).is_some_and(|id| id != aberto.id) {
                    log::info!("[{}] dispositivo mudou (conectado, desconectado ou novo padrão): reabrindo", canal.nome());
                    break;
                }
            }
            let esperado = t0 + Dur::microseconds((n as f64 / TAXA as f64 * 1e6) as i64);
            if aberto.evento.wait_for_event(200).is_err() {
                // sem pacotes: no loopback é silêncio; depois de 1 s é lacuna
                if Utc::now() - esperado > Dur::seconds(1) && cortador.ativo() {
                    if let Some(t) = cortador.lacuna() {
                        emitir(canal, t, &estado, &fila, mic_tx.as_ref(), chamada_no_trecho, &aberto.dispositivo);
                    }
                    chamada_no_trecho = false;
                }
                continue;
            }
            bytes.clear();
            loop {
                match aberto.captura.get_next_packet_size() {
                    Ok(Some(0)) | Ok(None) => break,
                    Ok(Some(_)) => {
                        if let Err(e) = aberto.captura.read_from_device_to_deque(&mut bytes) {
                            estado.registrar_erro(format!("[{}] leitura: {e}", canal.nome()));
                            break;
                        }
                    }
                    Err(e) => {
                        estado.registrar_erro(format!("[{}] pacote: {e}", canal.nome()));
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                continue;
            }
            let (a, b) = bytes.as_slices();
            let novas: Vec<f32> = a
                .iter()
                .chain(b.iter())
                .copied()
                .collect::<Vec<u8>>()
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            if canal == Canal::Mic {
                if let Some(g) = estado.gravacao_voz.lock().unwrap().as_mut() {
                    g.extend_from_slice(&novas);
                }
                // medidor do painel: pico do pacote, com queda suave
                let pico = novas.iter().fold(0f32, |m, x| m.max(x.abs())).min(1.0);
                let nivel = pico.max(estado.nivel_mic() * 0.85);
                estado.nivel_mic.store(nivel.to_bits(), Ordering::Relaxed);
            }

            // lacuna de relógio (pacotes pararam e voltaram): fecha o trecho e reancora
            let agora = Utc::now();
            let dur_novas = Dur::microseconds((novas.len() as f64 / TAXA as f64 * 1e6) as i64);
            if agora - (esperado + dur_novas) > Dur::milliseconds(500) {
                if let Some(t) = cortador.lacuna() {
                    emitir(canal, t, &estado, &fila, mic_tx.as_ref(), chamada_no_trecho, &aberto.dispositivo);
                }
                chamada_no_trecho = false;
                pendente.clear();
                t0 = agora - dur_novas;
                n = 0;
            }
            pendente.extend_from_slice(&novas);
            let mut usado = 0;
            while pendente.len() - usado >= JANELA {
                let janela = &pendente[usado..usado + JANELA];
                let ts = t0 + Dur::microseconds((n as f64 / TAXA as f64 * 1e6) as i64);
                let prob = vad.prob(janela);
                if estado.em_chamada.load(Ordering::Relaxed) && (cortador.ativo() || prob >= 0.5) {
                    chamada_no_trecho = true;
                }
                if let Some(t) = cortador.janela(janela, ts, prob) {
                    emitir(canal, t, &estado, &fila, mic_tx.as_ref(), chamada_no_trecho, &aberto.dispositivo);
                    chamada_no_trecho = estado.em_chamada.load(Ordering::Relaxed);
                }
                usado += JANELA;
                n += JANELA;
            }
            pendente.drain(..usado);
        }
        let _ = aberto.cliente.stop_stream();
        if canal == Canal::Mic {
            *estado.mic_aberto.lock().unwrap() = None;
            estado.nivel_mic.store(0, Ordering::Relaxed);
        }
        if let Some(t) = cortador.lacuna() {
            emitir(canal, t, &estado, &fila, mic_tx.as_ref(), chamada_no_trecho, &aberto.dispositivo);
        }
        chamada_no_trecho = false;
    }
    // fecha o canal da thread de voz e espera ela enfileirar o que falta
    drop(mic_tx);
    if let Some(h) = voz_thread {
        let _ = h.join();
    }
}

fn hora_local(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).to_rfc3339_opts(chrono::SecondsFormat::Millis, false)
}

/// Um trecho do mic a caminho da thread de voz (a identificação leva 1–3 s e não pode travar a leitura).
pub struct Pedido {
    trecho: Trecho,
    em_chamada: bool,
    dispositivo: String,
}

fn emitir(
    canal: Canal,
    t: Trecho,
    estado: &Estado,
    fila: &Fila,
    mic: Option<&mpsc::Sender<Pedido>>,
    em_chamada: bool,
    dispositivo: &str,
) {
    if let (Canal::Mic, Some(tx)) = (canal, mic) {
        let _ = tx.send(Pedido { trecho: t, em_chamada, dispositivo: dispositivo.to_string() });
        return;
    }
    // áudio do sistema: só em chamada, e é sempre "os outros"
    let segundos = (t.fim - t.inicio).num_milliseconds() as f32 / 1000.0;
    if !em_chamada {
        let motivo = if estado.tocando_midia.load(Ordering::Relaxed) { "mídia (não transcrita)" } else { "fora de chamada" };
        descartar(canal, estado, segundos, motivo);
        return;
    }
    let p = Pedaco { amostras: &t.amostras, inicio: t.inicio, fim: t.fim, razao_fala: t.razao_fala, interlocutor: None };
    enfileirar(canal, &p, estado, fila, true, dispositivo);
}

fn descartar(canal: Canal, estado: &Estado, segundos: f32, motivo: &str) {
    estado.descartados.fetch_add(1, Ordering::Relaxed);
    log::info!("[{}] trecho de {segundos:.1} s descartado no PC: {motivo}", canal.nome());
}

/// Parte de um trecho que vai sozinha para a transcrição (um turno de quem fala, ou o trecho inteiro).
struct Pedaco<'a> {
    amostras: &'a [f32],
    inicio: DateTime<Utc>,
    fim: DateTime<Utc>,
    razao_fala: f32,
    /// "Eu", nome de pessoa cadastrada, "outra pessoa", "ambiente"; None = regra padrão do cérebro (mic = Eu, loopback = os outros)
    interlocutor: Option<&'a str>,
}

fn enfileirar(canal: Canal, p: &Pedaco, estado: &Estado, fila: &Fila, em_chamada: bool, dispositivo: &str) {
    let janela = estado.janela_atual();
    let (app, titulo) = if em_chamada {
        let app = estado.app_chamada.lock().unwrap().clone().unwrap_or_else(|| crate::win::nome_app(&janela.processo));
        (app, crate::win::cortar(&janela.titulo, 300))
    } else {
        ("Presencial".to_string(), "conversa presencial".to_string())
    };
    let segundos = (p.fim - p.inicio).num_milliseconds() as f32 / 1000.0;
    let id = uuid::Uuid::now_v7().to_string();
    let meta = json!({
        "id": id,
        "canal": canal.nome(),
        "ts_inicio": hora_local(p.inicio),
        "ts_fim": hora_local(p.fim),
        "dispositivo": dispositivo,
        "app": app,
        "titulo": titulo,
        "em_chamada": em_chamada,
        "vad_ratio": (p.razao_fala * 100.0).round() / 100.0,
        "interlocutor": p.interlocutor,
    });
    let wav = match para_wav(p.amostras) {
        Ok(w) => w,
        Err(e) => {
            estado.registrar_erro(format!("wav: {e}"));
            return;
        }
    };
    match fila.por(Tipo::Audio, &meta.to_string(), &wav) {
        Ok(_) => {
            estado.trechos_audio.fetch_add(1, Ordering::Relaxed);
            let quem = p.interlocutor.unwrap_or(if canal == Canal::Mic { "Eu" } else { "os outros" });
            log::info!("[{}] {segundos:.1} s na fila · {quem} · {app}", canal.nome());
            // cópia para reouvir depois (mesmo id do trecho no cérebro)
            if let Err(e) = crate::gravacoes::guardar(&id, canal.nome(), p.inicio, p.fim, Some(quem), &app, &wav, estado.cfg().dias_gravacao) {
                log::warn!("[gravações] não consegui guardar o áudio: {e:#}");
            }
        }
        Err(e) => estado.registrar_erro(format!("fila: {e}")),
    }
}

// ---------------------------------------------------------------------------------------------
// Thread de voz do microfone: regra do interlocutor + modo ambiente
// ---------------------------------------------------------------------------------------------

/// Contexto mantido antes e depois da voz do dono numa conversa presencial.
const CONTEXTO_CONVERSA_S: i64 = 120;
/// fala do dono que basta para dizer "eu estou nesta conversa"
const MIN_FALA_DONO_S: f32 = 1.0;

/// Turno guardado em memória (nunca em disco) esperando a voz do dono aparecer.
struct Retido {
    amostras: Vec<f32>,
    inicio: DateTime<Utc>,
    fim: DateTime<Utc>,
    razao_fala: f32,
    interlocutor: String,
    dispositivo: String,
}

fn razao(probs: &[f32], ini: usize, fim: usize) -> f32 {
    let (a, b) = (ini / JANELA, fim.div_ceil(JANELA).min(probs.len()));
    if b <= a { 1.0 } else { probs[a..b].iter().filter(|p| **p >= 0.5).count() as f32 / (b - a) as f32 }
}

fn deslocar(t: DateTime<Utc>, amostras: usize) -> DateTime<Utc> {
    t + Dur::microseconds((amostras as f64 / TAXA as f64 * 1e6) as i64)
}

pub fn processar_mic(rx: mpsc::Receiver<Pedido>, estado: Arc<Estado>, fila: Arc<Fila>) {
    let mut modelo: Option<voz::Voz> = None;
    let mut modelo_falhou = false;
    let mut ultimo_eu: Option<DateTime<Utc>> = None;
    let mut retidos: Vec<Retido> = vec![];
    let expirar = |retidos: &mut Vec<Retido>, agora: DateTime<Utc>, estado: &Estado| {
        let antes = retidos.len();
        retidos.retain(|r| (agora - r.fim).num_seconds() <= CONTEXTO_CONVERSA_S);
        let n = antes - retidos.len();
        if n > 0 {
            estado.descartados.fetch_add(n as u64, Ordering::Relaxed);
            log::info!("[mic] {n} turno(s) descartados no PC: conversa sem a sua voz");
        }
    };

    loop {
        let pedido = match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(p) => p,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                expirar(&mut retidos, Utc::now(), &estado);
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let Pedido { trecho: t, em_chamada, dispositivo } = pedido;
        let cfg = estado.cfg();
        let segundos = (t.fim - t.inicio).num_milliseconds() as f32 / 1000.0;
        // vozes conhecidas: a sua ("Eu") e as das pessoas cadastradas por nome
        let refs = voz::referencias(cfg.limiar_voz);
        if !refs.is_empty() && modelo.is_none() && !modelo_falhou {
            match voz::Voz::carregar(&voz::caminho_modelo()) {
                Ok(v) => {
                    log::info!("[mic] reconhecimento de voz pronto");
                    modelo = Some(v);
                }
                Err(e) => {
                    modelo_falhou = true;
                    estado.registrar_erro(format!("modelo de voz indisponível: {e:#}"));
                }
            }
        }

        // nenhuma voz cadastrada: não dá para saber quem falou
        let (false, Some(v)) = (refs.is_empty(), modelo.as_mut()) else {
            match (em_chamada, cfg.modo_mic) {
                (true, _) => {
                    let p = Pedaco { amostras: &t.amostras, inicio: t.inicio, fim: t.fim, razao_fala: t.razao_fala, interlocutor: None };
                    enfileirar(Canal::Mic, &p, &estado, &fila, true, &dispositivo);
                }
                (false, ModoMic::Sempre) => {
                    let p = Pedaco { amostras: &t.amostras, inicio: t.inicio, fim: t.fim, razao_fala: t.razao_fala, interlocutor: Some("ambiente") };
                    enfileirar(Canal::Mic, &p, &estado, &fila, false, &dispositivo);
                }
                (false, ModoMic::Ambiente) => descartar(Canal::Mic, &estado, segundos, "ambiente precisa da sua voz cadastrada"),
                (false, ModoMic::SoEmChamada) => descartar(Canal::Mic, &estado, segundos, "fora de chamada"),
            }
            continue;
        };
        if !em_chamada && cfg.modo_mic == ModoMic::SoEmChamada {
            descartar(Canal::Mic, &estado, segundos, "fora de chamada");
            continue;
        }

        let inicio_calc = Instant::now();
        let turnos = match voz::turnos(v, &refs, &t.amostras, &t.probs) {
            Ok(ts) => ts,
            Err(e) => {
                log::warn!("[mic] reconhecimento de voz falhou ({e:#}); trecho vai sem rótulo");
                // em chamada, o microfone é você; fora dela, não dá para saber
                let quem = if em_chamada { refs.iter().position(|r| r.rotulo == "Eu") } else { None };
                vec![voz::Turno { inicio: 0, fim: t.amostras.len(), quem, semelhanca: 0.0 }]
            }
        };
        let segs = |x: &voz::Turno| (x.fim - x.inicio) as f32 / TAXA as f32;
        let fala_dono: f32 = turnos.iter().filter(|x| x.rotulo(&refs) == "Eu").map(segs).sum();
        let mut por_quem: Vec<(&str, f32)> = vec![];
        for x in &turnos {
            match por_quem.iter_mut().find(|(n, _)| *n == x.rotulo(&refs)) {
                Some((_, s)) => *s += segs(x),
                None => por_quem.push((x.rotulo(&refs), segs(x))),
            }
        }
        let resumo: Vec<String> = por_quem.iter().map(|(n, s)| format!("{n} {s:.1} s")).collect();
        log::info!(
            "[mic] {segundos:.1} s → {} turno(s): {} ({} ms)",
            turnos.len(),
            resumo.join(", "),
            inicio_calc.elapsed().as_millis()
        );
        let pedacos: Vec<Retido> = turnos
            .iter()
            .map(|x| Retido {
                amostras: t.amostras[x.inicio..x.fim].to_vec(),
                inicio: deslocar(t.inicio, x.inicio),
                fim: deslocar(t.inicio, x.fim),
                razao_fala: razao(&t.probs, x.inicio, x.fim),
                interlocutor: x.rotulo(&refs).to_string(),
                dispositivo: dispositivo.clone(),
            })
            .collect();
        // vozes sem nome que sobem para a transcrição: entram nos grupos de "vozes frequentes" (o que é descartado
        // ou fica retido no PC não entra)
        let mut sem_nome: Vec<Vec<f32>> = vec![];
        let mut enviar = |r: &Retido| {
            let p = Pedaco { amostras: &r.amostras, inicio: r.inicio, fim: r.fim, razao_fala: r.razao_fala, interlocutor: Some(r.interlocutor.as_str()) };
            enfileirar(Canal::Mic, &p, &estado, &fila, em_chamada, &r.dispositivo);
            if r.interlocutor == "outra pessoa" {
                sem_nome.push(r.amostras.clone());
            }
        };

        let dono_presente = fala_dono >= MIN_FALA_DONO_S;
        if em_chamada || cfg.modo_mic == ModoMic::Sempre {
            pedacos.iter().for_each(&mut enviar);
            if dono_presente {
                ultimo_eu = Some(t.fim);
            }
        } else {
            // modo ambiente
            expirar(&mut retidos, t.inicio, &estado);
            if dono_presente {
                for r in retidos.drain(..) {
                    enviar(&r);
                }
                pedacos.iter().for_each(&mut enviar);
                ultimo_eu = Some(t.fim);
            } else if ultimo_eu.is_some_and(|u| (t.inicio - u).num_seconds() <= CONTEXTO_CONVERSA_S) {
                // você estava na conversa há pouco: o que os outros dizem em seguida entra
                pedacos.iter().for_each(&mut enviar);
            } else {
                log::info!("[mic] {segundos:.1} s sem a sua voz: guardado em memória por até 2 min, esperando você falar");
                retidos.extend(pedacos);
            }
        }
        for a in sem_nome {
            if let Err(e) = desconhecidas::observar(v, &a, Utc::now()) {
                log::warn!("[mic] vozes frequentes: {e:#}");
            }
        }
    }
}

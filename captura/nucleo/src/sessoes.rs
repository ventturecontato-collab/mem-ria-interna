//! Chamada × mídia pelas sessões de áudio (IAudioSessionManager2):
//! quem segura o microfone? (Teams, Meet no navegador, Zoom, WhatsApp… = chamada)
//! quem está tocando sem chamada? (Spotify, YouTube = mídia, que não é transcrita)
//! Também acompanha o bloqueio da sessão (pausa tudo).

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use wasapi::{DeviceEnumerator, Direction, Role, SessionState};

use crate::estado::Estado;
use crate::win;

#[derive(Debug, Default, Clone)]
pub struct Situacao {
    /// processos com sessão de captura ativa no microfone (fora o nosso)
    pub segurando_mic: Vec<String>,
    /// processos tocando áudio (fora o nosso)
    pub tocando: Vec<String>,
}

fn processos_ativos(direcao: Direction, papel: Role) -> anyhow::Result<Vec<String>> {
    let en = DeviceEnumerator::new()?;
    processos_no_dispositivo(&en.get_default_device_for_role(direcao, papel)?)
}

/// Processos com sessão ativa em qualquer microfone conectado (o app de chamada pode usar um que não é o padrão).
fn processos_em_todos_os_microfones() -> anyhow::Result<Vec<String>> {
    let en = DeviceEnumerator::new()?;
    let mut saida = vec![];
    for d in &en.get_device_collection(Direction::Capture)? {
        for p in processos_no_dispositivo(&d?).unwrap_or_default() {
            if !saida.contains(&p) {
                saida.push(p);
            }
        }
    }
    Ok(saida)
}

fn processos_no_dispositivo(dispositivo: &wasapi::Device) -> anyhow::Result<Vec<String>> {
    let meu = std::process::id();
    let gerente = dispositivo.get_iaudiosessionmanager()?;
    let lista = gerente.get_audiosessionenumerator()?;
    let mut saida = vec![];
    for i in 0..lista.get_count()? {
        let s = lista.get_session(i)?;
        if s.get_state()? != SessionState::Active {
            continue;
        }
        let pid = s.get_process_id().unwrap_or(0);
        if pid == 0 || pid == meu {
            continue;
        }
        if let Some(nome) = win::nome_processo(pid) {
            if !saida.contains(&nome) {
                saida.push(nome);
            }
        }
    }
    Ok(saida)
}

pub fn situacao() -> Situacao {
    let mut s = Situacao::default();
    if let Ok(v) = processos_em_todos_os_microfones() {
        s.segurando_mic = v;
    }
    if let Ok(v) = processos_ativos(Direction::Render, Role::Console) {
        s.tocando = v;
    }
    s
}

/// Laço de 1 s: atualiza em_chamada, tocando_midia, app da chamada e bloqueio.
pub fn monitorar(estado: Arc<Estado>) {
    let _ = wasapi::initialize_mta();
    let mut ultimo_log = String::new();
    while !estado.deve_parar() {
        let s = situacao();
        let em_chamada = !s.segurando_mic.is_empty();
        estado.em_chamada.store(em_chamada, Ordering::Relaxed);
        estado.tocando_midia.store(!em_chamada && !s.tocando.is_empty(), Ordering::Relaxed);
        let cfg = estado.cfg();
        let app = s
            .segurando_mic
            .iter()
            .find(|p| cfg.apps_chamada.contains(p))
            .or(s.segurando_mic.first())
            .map(|p| win::nome_app(p));
        *estado.app_chamada.lock().unwrap() = app;

        let bloqueado = win::sessao_bloqueada();
        estado.bloqueado.store(bloqueado, Ordering::Relaxed);

        let resumo = format!("mic: {:?} · tocando: {:?} · bloqueado: {bloqueado}", s.segurando_mic, s.tocando);
        if resumo != ultimo_log {
            log::info!("[sessões] {resumo}");
            ultimo_log = resumo;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

//! Núcleo da captura da Memória Ambiente (Windows).
//! Threads: sessões de áudio (chamada/mídia/bloqueio) · mic · áudio do sistema · tela · envio.
//! Tudo o que sai passa pela fila durável; o cérebro é quem transcreve, filtra e guarda.

pub mod audio;
pub mod config;
pub mod cortador;
pub mod desconhecidas;
pub mod envio;
pub mod estado;
pub mod fila;
pub mod gravacoes;
pub mod onnx;
pub mod sessoes;
pub mod tela;
pub mod vad;
pub mod voz;
pub mod win;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::thread::JoinHandle;

use config::{Config, pasta_dados};
use estado::Estado;
use fila::Fila;

pub struct Captura {
    pub estado: Arc<Estado>,
    pub fila: Arc<Fila>,
    threads: Vec<JoinHandle<()>>,
}

fn disparar(nome: &str, f: impl FnOnce() + Send + 'static) -> JoinHandle<()> {
    std::thread::Builder::new().name(nome.to_string()).spawn(f).expect("thread")
}

impl Captura {
    /// Liga tudo. Cada fonte respeita sua chave (mic/sistema/tela) e o modo privado a todo momento.
    pub fn iniciar(config: Config) -> anyhow::Result<Captura> {
        let fila = Arc::new(Fila::abrir(&pasta_dados().join("saida.sqlite"))?);
        let estado = Arc::new(Estado::novo(config));
        let mut threads = vec![];
        {
            let e = estado.clone();
            threads.push(disparar("sessoes", move || sessoes::monitorar(e)));
        }
        for canal in [audio::Canal::Mic, audio::Canal::Sistema] {
            let (e, f) = (estado.clone(), fila.clone());
            threads.push(disparar(canal.nome(), move || audio::rodar(canal, e, f)));
        }
        {
            let (e, f) = (estado.clone(), fila.clone());
            threads.push(disparar("tela", move || tela::rodar(e, f)));
        }
        {
            let (e, f) = (estado.clone(), fila.clone());
            threads.push(disparar("envio", move || envio::rodar(e, f)));
        }
        log::info!("captura iniciada · cérebro em {}", estado.cfg().servidor);
        Ok(Captura { estado, fila, threads })
    }

    /// Muda a configuração em uso e grava em %APPDATA%\MemoriaAmbiente\config.json.
    pub fn alterar(&self, f: impl FnOnce(&mut Config)) -> anyhow::Result<()> {
        let mut c = self.estado.config.write().unwrap();
        f(&mut c);
        c.salvar()
    }

    pub fn privado(&self, ligado: bool) {
        self.estado.privado.store(ligado, Ordering::Relaxed);
        log::info!("modo privado: {}", if ligado { "ligado" } else { "desligado" });
    }

    /// Para as threads; o que estiver na fila continua no disco e sai na próxima vez.
    pub fn parar(self) {
        self.estado.parar.store(true, Ordering::Relaxed);
        for t in self.threads {
            let _ = t.join();
        }
        log::info!("captura parada");
    }
}

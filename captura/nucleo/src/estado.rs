//! Estado compartilhado entre as threads de captura, o envio e a bandeja.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

use crate::config::Config;

#[derive(Default, Clone, Debug)]
pub struct JanelaAtiva {
    pub processo: String,
    pub titulo: String,
    pub url: Option<String>,
}

#[derive(Default)]
pub struct Estado {
    pub config: RwLock<Config>,
    /// modo privado (bandeja ou tecla): nada é capturado
    pub privado: AtomicBool,
    /// sessão bloqueada ou em suspensão: tela pausa, áudio pausa (política)
    pub bloqueado: AtomicBool,
    /// algum app está usando o microfone (chamada)
    pub em_chamada: AtomicBool,
    /// algum app está tocando áudio sem chamada (mídia)
    pub tocando_midia: AtomicBool,
    pub janela: Mutex<JanelaAtiva>,
    /// app que segura o microfone (Teams, Chrome…) durante uma chamada
    pub app_chamada: Mutex<Option<String>>,
    pub parar: AtomicBool,
    // contadores para a bandeja
    pub trechos_audio: AtomicU64,
    pub registros_tela: AtomicU64,
    pub enviados: AtomicU64,
    pub descartados: AtomicU64,
    pub ultimo_erro: Mutex<Option<String>>,
    /// microfone aberto agora (nome amigável) e nível de pico recente (0–1, bits de f32) para o medidor do painel
    pub mic_aberto: Mutex<Option<String>>,
    pub nivel_mic: AtomicU32,
    /// gravação em andamento para o cadastro/teste da voz (o mic copia as amostras cruas aqui)
    pub gravacao_voz: Mutex<Option<Vec<f32>>>,
}

impl Estado {
    pub fn novo(config: Config) -> Estado {
        Estado { config: RwLock::new(config), ..Default::default() }
    }

    pub fn cfg(&self) -> Config {
        self.config.read().unwrap().clone()
    }

    pub fn capturando(&self) -> bool {
        !self.privado.load(Ordering::Relaxed) && !self.bloqueado.load(Ordering::Relaxed)
    }

    pub fn deve_parar(&self) -> bool {
        self.parar.load(Ordering::Relaxed)
    }

    pub fn nivel_mic(&self) -> f32 {
        f32::from_bits(self.nivel_mic.load(Ordering::Relaxed))
    }

    pub fn janela_atual(&self) -> JanelaAtiva {
        self.janela.lock().unwrap().clone()
    }

    pub fn registrar_erro(&self, msg: impl Into<String>) {
        let m = msg.into();
        log::warn!("{m}");
        *self.ultimo_erro.lock().unwrap() = Some(m);
    }

    /// Apaga o aviso do painel, mas só se ele ainda for este (um erro mais novo continua à vista).
    pub fn limpar_erro(&self, msg: &str) {
        let mut e = self.ultimo_erro.lock().unwrap();
        if e.as_deref() == Some(msg) {
            *e = None;
        }
    }

    pub fn resumo(&self) -> String {
        let c = self.cfg();
        let estado = if self.privado.load(Ordering::Relaxed) {
            "modo privado".to_string()
        } else if self.bloqueado.load(Ordering::Relaxed) {
            "pausado (sessão bloqueada)".to_string()
        } else {
            let mut fontes = vec![];
            if c.mic_ativo {
                fontes.push("mic");
            }
            if c.sistema_ativo {
                fontes.push("áudio do sistema");
            }
            if c.tela_ativa {
                fontes.push("tela");
            }
            if fontes.is_empty() { "tudo desligado".into() } else { format!("gravando: {}", fontes.join(", ")) }
        };
        format!(
            "{estado} · {} trechos de áudio · {} registros de tela · {} enviados",
            self.trechos_audio.load(Ordering::Relaxed),
            self.registros_tela.load(Ordering::Relaxed),
            self.enviados.load(Ordering::Relaxed)
        )
    }
}

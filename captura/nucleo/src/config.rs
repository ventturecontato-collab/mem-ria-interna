//! Configuração da captura (%APPDATA%\MemoriaAmbiente\config.json) e pastas de dados.
//! As listas de privacidade são o "molde do Recall": o que bate aqui não gera registro nenhum.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModoMic {
    /// Envia a fala do microfone só quando um app de chamada está usando o mic.
    /// É o padrão enquanto a regra do interlocutor (voz do dono) não existe: sem ela,
    /// "sempre" gravaria conversas de terceiros no ambiente.
    SoEmChamada,
    /// Ouvir o ambiente com a regra do interlocutor: fora de chamada, só sobem conversas em que a voz do dono
    /// aparece (com até 2 min de contexto antes e depois); cada turno vai marcado "Eu" ou "outra pessoa".
    /// Exige o cadastro da voz (minha_voz.json).
    Ambiente,
    /// Tudo o que o microfone ouvir fora de chamada, mesmo sem a voz do dono ("tudo ao meu redor").
    /// Com a voz cadastrada, cada turno vai marcado "Eu" ou "outra pessoa"; sem ela, "ambiente".
    Sempre,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub servidor: String,
    pub token: String,
    pub mic_ativo: bool,
    pub sistema_ativo: bool,
    pub tela_ativa: bool,
    pub modo_mic: ModoMic,
    /// id do microfone escolhido (WASAPI); None = o padrão de comunicações do Windows.
    /// Se o escolhido for desconectado, usa o padrão até ele voltar.
    pub dispositivo_mic: Option<String>,
    /// semelhança mínima (cosseno) para uma janela de 1,5 s ser a voz do dono; None = o limiar calibrado no cadastro
    pub limiar_voz: Option<f32>,
    /// limiar de fala do Silero (0–1)
    pub limiar_vad: f32,
    /// áudio que não conseguiu ser enviado em X minutos é descartado (o áudio só existe em trânsito)
    pub audio_espera_max_min: u64,
    /// por quantos dias o áudio transcrito fica guardado no PC para reouvir (0 = não guarda)
    pub dias_gravacao: u32,
    /// processos (exe, minúsculo) que nunca são capturados na tela
    pub apps_vetados: Vec<String>,
    /// trechos de título que vetam a janela (InPrivate, Incognito, bancos, prontuários…)
    pub titulos_vetados: Vec<String>,
    /// trechos de domínio que vetam a página
    pub sites_vetados: Vec<String>,
    /// processos que contam como "chamada" quando seguram o microfone (além de qualquer outro processo com o mic aberto)
    pub apps_chamada: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        Self {
            servidor: "http://127.0.0.1:8787".into(),
            token: String::new(),
            mic_ativo: true,
            sistema_ativo: true,
            tela_ativa: true,
            modo_mic: ModoMic::SoEmChamada,
            dispositivo_mic: None,
            limiar_voz: None,
            limiar_vad: 0.5,
            audio_espera_max_min: 30,
            dias_gravacao: 7,
            apps_vetados: s(&[
                "1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe", "lastpass.exe",
                "dashlane.exe", "nordpass.exe", "proton pass.exe",
            ]),
            titulos_vetados: s(&[
                "inprivate", "incognito", "anônima", "anonima", "private browsing", "navegação privada",
                "ventture health", "prontuário", "prontuario", "internet banking", "itaú", "bradesco",
                "santander", "banco do brasil", "caixa econômica", "nubank", "banco inter", "c6 bank",
                "btg pactual", "1password", "bitwarden", "keepass",
            ]),
            sites_vetados: s(&[
                "gov.br", "itau.com.br", "bradesco.com.br", "santander.com.br", "bb.com.br", "caixa.gov.br",
                "nubank.com.br", "bancointer.com.br", "inter.co", "c6bank.com.br", "btgpactual.com",
                "mercadopago.com", "paypal.com",
            ]),
            apps_chamada: s(&[
                "ms-teams.exe", "teams.exe", "zoom.exe", "whatsapp.exe", "whatsapp.root.exe", "slack.exe",
                "discord.exe", "skype.exe", "webex.exe", "telegram.exe",
            ]),
        }
    }
}

/// %APPDATA%\MemoriaAmbiente (configuração)
pub fn pasta_config() -> PathBuf {
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    base.join("MemoriaAmbiente")
}

/// %LOCALAPPDATA%\MemoriaAmbiente (fila e modelos; fora do OneDrive)
pub fn pasta_dados() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    base.join("MemoriaAmbiente")
}

pub fn caminho_modelo_vad() -> PathBuf {
    pasta_dados().join("modelos").join("silero_vad.onnx")
}

impl Config {
    pub fn carregar() -> Config {
        let caminho = pasta_config().join("config.json");
        let mut c: Config = std::fs::read_to_string(&caminho)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        if let Ok(t) = std::env::var("MEMORIA_TOKEN") {
            if !t.is_empty() {
                c.token = t;
            }
        }
        if let Ok(s) = std::env::var("MEMORIA_SERVIDOR") {
            if !s.is_empty() {
                c.servidor = s;
            }
        }
        c
    }

    pub fn salvar(&self) -> anyhow::Result<()> {
        let pasta = pasta_config();
        std::fs::create_dir_all(&pasta)?;
        std::fs::write(pasta.join("config.json"), serde_json::to_string_pretty(self)?)?;
        Ok(())
    }

    /// Lê MEMORIA_TOKEN de um .env (o do cérebro), para desenvolvimento.
    pub fn token_de_env(caminho: &std::path::Path) -> Option<String> {
        let texto = std::fs::read_to_string(caminho).ok()?;
        texto
            .lines()
            .find_map(|l| l.strip_prefix("MEMORIA_TOKEN=").map(|v| v.trim().to_string()))
    }
}

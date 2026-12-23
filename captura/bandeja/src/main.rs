//! Memória Ambiente na bandeja do Windows.
//! Menu: o que está ligado (mic, áudio do sistema, tela), modo privado, painel e sair.
//! Atalhos: Ctrl+Alt+M abre o painel · Ctrl+Alt+P liga/desliga o modo privado.
//! O painel (Hoje / Perguntar / Ajustes) fala só com os comandos daqui: o token do cérebro não vai para a página.
//! O painel aparece em prints normalmente; a captura de tela do app pula o OCR quando ele está na frente.

// sem console em nenhuma build: o log vai para %LOCALAPPDATA%\MemoriaAmbiente\captura.log
#![windows_subsystem = "windows"]

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use nucleo::Captura;
use nucleo::config::{Config, ModoMic, pasta_dados};
use nucleo::estado::Estado;
use nucleo::fila::Fila;

const ICONE: &[u8] = include_bytes!("../icons/bandeja.png");
const ICONE_PRIVADO: &[u8] = include_bytes!("../icons/bandeja-privado.png");

struct Itens {
    status: MenuItem<Wry>,
    mic: CheckMenuItem<Wry>,
    sistema: CheckMenuItem<Wry>,
    tela: CheckMenuItem<Wry>,
    privado: CheckMenuItem<Wry>,
    ambiente: CheckMenuItem<Wry>,
    tudo: CheckMenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
}

struct App {
    captura: Mutex<Option<Captura>>,
    estado: Arc<Estado>,
    fila: Arc<Fila>,
    itens: Itens,
}

// ---------------------------------------------------------------------------------------------
// Ações comuns ao menu, aos atalhos e ao painel
// ---------------------------------------------------------------------------------------------

fn mostrar_painel(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("painel") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn aplicar(app: &AppHandle, fonte: &str, ligado: bool) -> anyhow::Result<()> {
    let s = app.state::<App>();
    match fonte {
        "privado" => {
            s.estado.privado.store(ligado, Ordering::Relaxed);
            s.itens.privado.set_checked(ligado)?;
            if let Some(t) = app.tray_by_id("principal") {
                t.set_icon(Some(Image::from_bytes(if ligado { ICONE_PRIVADO } else { ICONE })?))?;
            }
            log::info!("modo privado: {}", if ligado { "ligado" } else { "desligado" });
        }
        "mic" | "sistema" | "tela" => {
            {
                let mut c = s.estado.config.write().unwrap();
                match fonte {
                    "mic" => c.mic_ativo = ligado,
                    "sistema" => c.sistema_ativo = ligado,
                    _ => c.tela_ativa = ligado,
                }
                c.salvar()?;
            }
            let item = match fonte {
                "mic" => &s.itens.mic,
                "sistema" => &s.itens.sistema,
                _ => &s.itens.tela,
            };
            item.set_checked(ligado)?;
            log::info!("{fonte}: {}", if ligado { "ligado" } else { "desligado" });
        }
        "autostart" => {
            if ligado {
                app.autolaunch().enable()?;
            } else {
                app.autolaunch().disable()?;
            }
            s.itens.autostart.set_checked(ligado)?;
        }
        // microfone fora de chamada: "ambiente" = só conversas com a sua voz; "tudo" = tudo ao redor
        "ambiente" | "tudo" => {
            let modo = match (fonte, ligado) {
                (_, false) => ModoMic::SoEmChamada,
                ("ambiente", true) => ModoMic::Ambiente,
                _ => ModoMic::Sempre,
            };
            if modo == ModoMic::Ambiente && nucleo::voz::carregar_perfil().is_none() {
                s.itens.ambiente.set_checked(false)?;
                mostrar_painel(app);
                anyhow::bail!("cadastre sua voz em Ajustes antes de ouvir conversas presenciais");
            }
            {
                let mut c = s.estado.config.write().unwrap();
                c.modo_mic = modo;
                c.salvar()?;
            }
            s.itens.ambiente.set_checked(modo == ModoMic::Ambiente)?;
            s.itens.tudo.set_checked(modo == ModoMic::Sempre)?;
            log::info!(
                "microfone fora de chamada: {}",
                match modo {
                    ModoMic::SoEmChamada => "descartado (só chamadas)",
                    ModoMic::Ambiente => "conversas com a sua voz",
                    ModoMic::Sempre => "tudo ao redor",
                }
            );
        }
        outro => anyhow::bail!("fonte desconhecida: {outro}"),
    }
    atualizar_status(app);
    let _ = app.emit("situacao", ());
    Ok(())
}

fn atualizar_status(app: &AppHandle) {
    let s = app.state::<App>();
    let resumo = s.estado.resumo();
    let _ = s.itens.status.set_text(&resumo);
    if let Some(t) = app.tray_by_id("principal") {
        let _ = t.set_tooltip(Some(format!("Memória Ambiente\n{resumo}")));
    }
}

fn sair(app: &AppHandle) {
    let s = app.state::<App>();
    s.estado.parar.store(true, Ordering::Relaxed);
    let captura = s.captura.lock().unwrap().take();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        if let Some(c) = captura {
            c.parar();
        }
        let _ = tx.send(());
    });
    // a fila é durável: se o envio estiver no meio de uma requisição, o item volta na próxima vez
    let _ = rx.recv_timeout(Duration::from_secs(3));
    app.exit(0);
}

// ---------------------------------------------------------------------------------------------
// Comandos do painel
// ---------------------------------------------------------------------------------------------

#[derive(serde::Serialize)]
struct Situacao {
    resumo: String,
    mic: bool,
    sistema: bool,
    tela: bool,
    privado: bool,
    bloqueado: bool,
    em_chamada: bool,
    app_chamada: Option<String>,
    modo_mic: Value,
    servidor: String,
    token_ok: bool,
    audio_na_fila: i64,
    tela_na_fila: i64,
    enviados: u64,
    descartados: u64,
    ultimo_erro: Option<String>,
    autostart: bool,
    /// microfone escolhido (id) ou null = padrão do Windows
    dispositivo_mic: Option<String>,
    /// microfone aberto agora (nome) e nível recente (0–1)
    mic_aberto: Option<String>,
    nivel_mic: f32,
    /// vozes frequentes sem nome esperando o dono ouvir e nomear
    vozes_sugeridas: usize,
}

#[tauri::command]
fn situacao(app: AppHandle) -> Situacao {
    let s = app.state::<App>();
    let c = s.estado.cfg();
    let (a, t) = s.fila.pendentes().unwrap_or((0, 0));
    Situacao {
        resumo: s.estado.resumo(),
        mic: c.mic_ativo,
        sistema: c.sistema_ativo,
        tela: c.tela_ativa,
        privado: s.estado.privado.load(Ordering::Relaxed),
        bloqueado: s.estado.bloqueado.load(Ordering::Relaxed),
        em_chamada: s.estado.em_chamada.load(Ordering::Relaxed),
        app_chamada: s.estado.app_chamada.lock().unwrap().clone(),
        modo_mic: serde_json::to_value(c.modo_mic).unwrap_or(Value::Null),
        servidor: c.servidor.clone(),
        token_ok: !c.token.is_empty(),
        audio_na_fila: a,
        tela_na_fila: t,
        enviados: s.estado.enviados.load(Ordering::Relaxed),
        descartados: s.estado.descartados.load(Ordering::Relaxed),
        ultimo_erro: s.estado.ultimo_erro.lock().unwrap().clone(),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        dispositivo_mic: c.dispositivo_mic.clone(),
        mic_aberto: s.estado.mic_aberto.lock().unwrap().clone(),
        nivel_mic: s.estado.nivel_mic(),
        vozes_sugeridas: nucleo::desconhecidas::quantas_sugeridas(),
    }
}

#[tauri::command]
async fn microfones() -> Result<Vec<nucleo::audio::Microfone>, String> {
    tauri::async_runtime::spawn_blocking(nucleo::audio::microfones)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[derive(serde::Serialize)]
struct SituacaoVoz {
    cadastrada: bool,
    segundos_de_fala: f32,
    consistencia: f32,
    limiar: f32,
    criado_em: Option<String>,
}

fn situacao_voz_agora() -> SituacaoVoz {
    match nucleo::voz::carregar_perfil() {
        Some(p) => SituacaoVoz {
            cadastrada: true,
            segundos_de_fala: p.segundos_de_fala,
            consistencia: p.consistencia,
            limiar: p.limiar,
            criado_em: Some(p.criado_em),
        },
        None => SituacaoVoz { cadastrada: false, segundos_de_fala: 0.0, consistencia: 0.0, limiar: 0.0, criado_em: None },
    }
}

#[tauri::command]
fn voz_situacao() -> SituacaoVoz {
    situacao_voz_agora()
}

/// Grava 30 s do microfone em uso e cria o perfil da sua voz (só o vetor; o áudio é descartado).
#[tauri::command]
async fn cadastrar_voz(app: AppHandle) -> Result<SituacaoVoz, String> {
    let estado = app.state::<App>().estado.clone();
    tauri::async_runtime::spawn_blocking(move || nucleo::voz::cadastrar(&estado, 30))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            log::warn!("cadastro da voz falhou: {e:#}");
            format!("{e:#}")
        })?;
    Ok(situacao_voz_agora())
}

/// Grava 6 s e diz se é a voz de `nome` (sem nome: a sua).
#[tauri::command]
async fn testar_voz(app: AppHandle, nome: Option<String>) -> Result<nucleo::voz::TesteVoz, String> {
    let estado = app.state::<App>().estado.clone();
    let alvo = nome.unwrap_or_else(|| "Eu".into());
    let r = tauri::async_runtime::spawn_blocking(move || nucleo::voz::testar_voz_de(&estado, &alvo, 6))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            log::warn!("teste da voz falhou: {e:#}");
            format!("{e:#}")
        })?;
    // no log vai só o resultado; os nomes das pessoas ficam fora
    log::info!(
        "teste da voz ({}): {} (semelhança {:.2}, limiar {:.2})",
        if r.alvo == "Eu" { "sua" } else { "de outra pessoa" },
        if r.quem == r.alvo { "reconhecida" } else { "não reconhecida" },
        r.semelhanca,
        r.limiar
    );
    Ok(r)
}

#[derive(serde::Serialize)]
struct PessoaVoz {
    nome: String,
    segundos_de_fala: f32,
    consistencia: f32,
    limiar: f32,
    criado_em: String,
    /// a mesma pessoa pode ter mais de uma voz guardada (gravada lendo o texto + ouvida no ambiente)
    referencias: usize,
    /// alguma delas veio de "vozes frequentes" (nomeada ouvindo os trechos)
    ouvida_no_ambiente: bool,
}

fn lista_pessoas() -> Vec<PessoaVoz> {
    let mut v: Vec<PessoaVoz> = vec![];
    for p in nucleo::voz::carregar_pessoas() {
        let ambiente = p.perfil.modelo.contains("ambiente");
        match v.iter_mut().find(|x| x.nome.eq_ignore_ascii_case(&p.nome)) {
            Some(x) => {
                x.referencias += 1;
                x.segundos_de_fala += p.perfil.segundos_de_fala;
                x.ouvida_no_ambiente |= ambiente;
            }
            None => v.push(PessoaVoz {
                nome: p.nome,
                segundos_de_fala: p.perfil.segundos_de_fala,
                consistencia: p.perfil.consistencia,
                limiar: p.perfil.limiar,
                criado_em: p.perfil.criado_em,
                referencias: 1,
                ouvida_no_ambiente: ambiente,
            }),
        }
    }
    v
}

#[tauri::command]
fn pessoas_voz() -> Vec<PessoaVoz> {
    lista_pessoas()
}

/// Grava 30 s da voz de outra pessoa (ela lê o texto no microfone em uso) e salva com o nome dado.
#[tauri::command]
async fn cadastrar_pessoa(app: AppHandle, nome: String) -> Result<Vec<PessoaVoz>, String> {
    let estado = app.state::<App>().estado.clone();
    tauri::async_runtime::spawn_blocking(move || nucleo::voz::cadastrar_pessoa(&estado, &nome, 30))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            log::warn!("cadastro de outra voz falhou: {e:#}");
            format!("{e:#}")
        })?;
    Ok(lista_pessoas())
}

#[tauri::command]
fn apagar_pessoa(nome: String) -> Result<Vec<PessoaVoz>, String> {
    nucleo::voz::apagar_pessoa(&nome).map_err(|e| e.to_string())?;
    log::info!("voz de outra pessoa apagada");
    Ok(lista_pessoas())
}

/// Vozes que aparecem muito e não são de ninguém cadastrado (para ouvir e dar nome).
#[tauri::command]
fn vozes_sugeridas() -> Vec<nucleo::desconhecidas::Sugestao> {
    nucleo::desconhecidas::sugestoes()
}

/// Um trecho curto (WAV) de uma voz sugerida, para tocar no painel.
#[tauri::command]
fn amostra_voz(id: u32, indice: usize) -> Result<tauri::ipc::Response, String> {
    nucleo::desconhecidas::amostra_wav(id, indice).map(tauri::ipc::Response::new).map_err(|e| format!("{e:#}"))
}

/// Dá nome a uma voz sugerida: ela passa a ser reconhecida como essa pessoa; os trechos são apagados.
#[tauri::command]
async fn nomear_voz(id: u32, nome: String) -> Result<Vec<PessoaVoz>, String> {
    tauri::async_runtime::spawn_blocking(move || nucleo::desconhecidas::nomear(id, &nome))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            log::warn!("nomear voz frequente falhou: {e:#}");
            format!("{e:#}")
        })?;
    Ok(lista_pessoas())
}

/// "Não reconheço": apaga os trechos e não sugere mais essa voz.
#[tauri::command]
fn descartar_voz(id: u32) -> Result<Vec<nucleo::desconhecidas::Sugestao>, String> {
    nucleo::desconhecidas::descartar(id).map_err(|e| format!("{e:#}"))?;
    log::info!("voz frequente descartada pelo usuário");
    Ok(nucleo::desconhecidas::sugestoes())
}

#[tauri::command]
fn apagar_voz(app: AppHandle) -> Result<(), String> {
    nucleo::voz::apagar_perfil().map_err(|e| e.to_string())?;
    // sem a voz, o modo "conversas com a sua voz" não funciona: volta para "só chamadas"
    // ("tudo ao redor" continua, só que sem separar "Eu" de "outra pessoa")
    if app.state::<App>().estado.cfg().modo_mic == ModoMic::Ambiente {
        aplicar(&app, "ambiente", false).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Só o nível do microfone (o medidor do painel pergunta várias vezes por segundo).
#[tauri::command]
fn nivel_mic(app: AppHandle) -> f32 {
    app.state::<App>().estado.nivel_mic()
}

/// Troca o microfone em uso (null volta ao padrão do Windows). A thread do mic percebe e reabre sozinha.
#[tauri::command]
fn escolher_microfone(app: AppHandle, id: Option<String>) -> Result<(), String> {
    let s = app.state::<App>();
    let mut c = s.estado.config.write().unwrap();
    c.dispositivo_mic = id.filter(|i| !i.is_empty());
    log::info!("microfone escolhido: {}", c.dispositivo_mic.as_deref().unwrap_or("padrão do Windows"));
    c.salvar().map_err(|e| e.to_string())
}

#[tauri::command]
fn alternar(app: AppHandle, fonte: String, ligado: bool) -> Result<(), String> {
    aplicar(&app, &fonte, ligado).map_err(|e| e.to_string())
}

#[tauri::command]
fn configurar(app: AppHandle, servidor: Option<String>, token: Option<String>) -> Result<(), String> {
    let s = app.state::<App>();
    let mut c = s.estado.config.write().unwrap();
    if let Some(v) = servidor.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        if !(v.starts_with("http://") || v.starts_with("https://")) {
            return Err("o endereço precisa começar com http:// ou https://".into());
        }
        c.servidor = v;
    }
    if let Some(t) = token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
        c.token = t;
    }
    c.salvar().map_err(|e| e.to_string())
}

/// Proxy para o cérebro: a página nunca vê o token.
async fn cerebro(app: &AppHandle, post: bool, caminho: String, corpo: Value) -> Result<Value, String> {
    let cfg = app.state::<App>().estado.cfg();
    if cfg.token.is_empty() {
        return Err("sem token do cérebro: defina em Ajustes".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let cliente = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(300)) // o resumo de um período pode levar alguns minutos
            .connect_timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| e.to_string())?;
        let url = format!("{}{caminho}", cfg.servidor.trim_end_matches('/'));
        let req = if post { cliente.post(url).json(&corpo) } else { cliente.get(url) };
        let r = req.bearer_auth(&cfg.token).send().map_err(|e| {
            if e.is_connect() {
                "o cérebro não está rodando (na pasta cerebro: npm start)".to_string()
            } else if e.is_timeout() {
                "o cérebro demorou demais para responder".to_string()
            } else {
                e.without_url().to_string()
            }
        })?;
        let status = r.status();
        let v: Value = r.json().map_err(|e| format!("resposta inválida do cérebro: {e}"))?;
        if status.is_success() {
            Ok(v)
        } else {
            Err(v.get("erro").and_then(Value::as_str).map(String::from).unwrap_or_else(|| status.to_string()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn hoje(app: AppHandle, dia: Option<String>) -> Result<Value, String> {
    let caminho = match dia {
        Some(d) if d.len() == 10 && d.chars().all(|c| c.is_ascii_digit() || c == '-') => format!("/hoje?dia={d}"),
        Some(_) => return Err("dia inválido".into()),
        None => "/hoje".into(),
    };
    cerebro(&app, false, caminho, Value::Null).await
}

/// números do período para a aba Painel (de/ate: AAAA-MM-DD, horário local)
#[tauri::command]
async fn painel(app: AppHandle, de: String, ate: String) -> Result<Value, String> {
    let ok = |d: &str| d.len() == 10 && d.chars().all(|c| c.is_ascii_digit() || c == '-');
    if !ok(&de) || !ok(&ate) {
        return Err("período inválido".into());
    }
    cerebro(&app, false, format!("/painel?de={de}&ate={ate}"), Value::Null).await
}

/// dias do mês (AAAA-MM) com conversas, fala e resumo pronto, para a aba Agenda
#[tauri::command]
async fn agenda(app: AppHandle, mes: String) -> Result<Value, String> {
    if mes.len() != 7 || !mes.chars().all(|c| c.is_ascii_digit() || c == '-') {
        return Err("mês inválido".into());
    }
    cerebro(&app, false, format!("/agenda?mes={mes}"), Value::Null).await
}

/// o resumo do dia que já existe (não gera nada; gerar é pelo perguntar)
#[tauri::command]
async fn resumo_dia(app: AppHandle, dia: String) -> Result<Value, String> {
    if dia.len() != 10 || !dia.chars().all(|c| c.is_ascii_digit() || c == '-') {
        return Err("dia inválido".into());
    }
    cerebro(&app, false, format!("/resumo-dia?dia={dia}"), Value::Null).await
}

#[tauri::command]
async fn perguntar(app: AppHandle, pergunta: String) -> Result<Value, String> {
    cerebro(&app, true, "/perguntar".into(), json!({ "pergunta": pergunta })).await
}

#[tauri::command]
async fn segmento(app: AppHandle, id: String) -> Result<Value, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("id inválido".into());
    }
    cerebro(&app, false, format!("/segmentos/{id}"), Value::Null).await
}

// ---------------------------------------------------------------------------------------------
// Gravações: ouvir o áudio de um período ("a gravação de 18/12 das 15 às 16h")
// ---------------------------------------------------------------------------------------------

type Utc = chrono::DateTime<chrono::Utc>;

fn data_iso(s: &str) -> Result<Utc, String> {
    chrono::DateTime::parse_from_rfc3339(s).map(|d| d.with_timezone(&chrono::Utc)).map_err(|_| format!("horário inválido: {s}"))
}

fn iso(t: Utc) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// O período em blocos de uma hora cheia (horário local): cada bloco vira um player.
fn blocos_de_hora(de: Utc, ate: Utc) -> Vec<(Utc, Utc)> {
    use chrono::{Duration as D, Local, Timelike};
    let mut v = vec![];
    let mut ini = de;
    while ini < ate {
        let l = ini.with_timezone(&Local);
        let hora_cheia = l - D::minutes(l.minute() as i64) - D::seconds(l.second() as i64) - D::nanoseconds(l.nanosecond() as i64);
        let fim = (hora_cheia + D::hours(1)).with_timezone(&chrono::Utc).min(ate);
        v.push((ini, fim));
        ini = fim;
    }
    v
}

#[derive(serde::Serialize)]
struct BlocoAudio {
    de: Utc,
    ate: Utc,
    trechos: usize,
    segundos: f64,
}

#[derive(serde::Serialize)]
struct TrechoNoBloco {
    id: String,
    bloco: usize,
    /// onde o trecho começa no áudio do bloco (s)
    pos: f64,
    inicio: Utc,
    interlocutor: Option<String>,
}

/// O que existe de um período: blocos de áudio (um por hora), onde cada trecho fica neles, e o texto falado.
#[tauri::command]
async fn gravacao(app: AppHandle, de: String, ate: String) -> Result<Value, String> {
    let (de_t, ate_t) = (data_iso(&de)?, data_iso(&ate)?);
    if ate_t <= de_t {
        return Err("o fim do período vem antes do começo".into());
    }
    if ate_t - de_t > chrono::Duration::days(2) {
        return Err("período longo demais: peça no máximo 2 dias de gravação por vez".into());
    }
    let (blocos, trechos, mais_antiga) = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let mut blocos = vec![];
        let mut trechos: Vec<TrechoNoBloco> = vec![];
        for (a, b) in blocos_de_hora(de_t, ate_t) {
            let gs = nucleo::gravacoes::periodo(a, b).map_err(|e| format!("{e:#}"))?;
            if gs.is_empty() {
                continue;
            }
            let tempos: Vec<(i64, i64)> = gs.iter().map(|g| (g.inicio.timestamp_millis(), g.fim.timestamp_millis())).collect();
            let (pos, total) = nucleo::gravacoes::disposicao(&tempos);
            let k = blocos.len();
            for (g, p) in gs.iter().zip(pos) {
                if !trechos.iter().any(|t| t.id == g.id) {
                    trechos.push(TrechoNoBloco { id: g.id.clone(), bloco: k, pos: p as f64 / 1000.0, inicio: g.inicio, interlocutor: g.interlocutor.clone() });
                }
            }
            blocos.push(BlocoAudio { de: a, ate: b, trechos: gs.len(), segundos: total as f64 / 1000.0 });
        }
        Ok((blocos, trechos, nucleo::gravacoes::mais_antiga()))
    })
    .await
    .map_err(|e| e.to_string())??;
    // o texto vem do cérebro; sem ele, o áudio ainda aparece
    let (falas, erro_texto) = match cerebro(&app, false, format!("/falas?de={}&ate={}", iso(de_t), iso(ate_t)), Value::Null).await {
        Ok(v) => (v.get("falas").cloned().unwrap_or(json!([])), None),
        Err(e) => (json!([]), Some(e)),
    };
    Ok(json!({ "de": de_t, "ate": ate_t, "blocos": blocos, "trechos": trechos, "falas": falas, "erro_texto": erro_texto, "audio_desde": mais_antiga }))
}

/// Salva o áudio do período em Downloads (um WAV) e mostra o arquivo no Explorer.
#[tauri::command]
async fn salvar_gravacao(de: String, ate: String) -> Result<String, String> {
    let (de_t, ate_t) = (data_iso(&de)?, data_iso(&ate)?);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let (wav, _) = nucleo::gravacoes::audio_do_periodo(de_t, ate_t).map_err(|e| format!("{e:#}"))?;
        let (a, b) = (de_t.with_timezone(&chrono::Local), ate_t.with_timezone(&chrono::Local));
        let nome = format!("Memoria Ambiente {} {}-{}.wav", a.format("%d-%m-%Y"), a.format("%Hh%M"), b.format("%Hh%M"));
        let pasta = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from).unwrap_or_default().join("Downloads");
        std::fs::create_dir_all(&pasta).map_err(|e| e.to_string())?;
        let caminho = pasta.join(nome);
        std::fs::write(&caminho, wav).map_err(|e| e.to_string())?;
        let _ = std::process::Command::new("explorer").arg(format!("/select,{}", caminho.display())).spawn();
        log::info!("gravação de um período salva em Downloads");
        Ok(caminho.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Apaga o áudio guardado do período (o texto transcrito continua).
#[tauri::command]
fn apagar_gravacao(de: String, ate: String) -> Result<usize, String> {
    nucleo::gravacoes::apagar_periodo(data_iso(&de)?, data_iso(&ate)?).map_err(|e| format!("{e:#}"))
}

/// %XX → byte (o painel manda os horários com encodeURIComponent)
fn decodificar_url(s: &str) -> String {
    let b = s.as_bytes();
    let mut v = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() + 1 && i + 3 <= b.len() {
            if let Ok(x) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                v.push(x);
                i += 3;
                continue;
            }
        }
        v.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&v).into_owned()
}

/// http://gravacao.localhost/periodo?de=ISO&ate=ISO → WAV do período (até 2 h; o painel baixa e toca)
fn responder_gravacao(uri: &str) -> tauri::http::Response<Vec<u8>> {
    let resposta = |status: u16, tipo: &str, corpo: Vec<u8>| {
        tauri::http::Response::builder()
            .status(status)
            .header("content-type", tipo)
            .header("access-control-allow-origin", "*")
            .body(corpo)
            .unwrap()
    };
    let consulta = uri.split_once('?').map(|x| x.1).unwrap_or("");
    let valor = |k: &str| consulta.split('&').filter_map(|p| p.split_once('=')).find(|(a, _)| *a == k).map(|(_, v)| decodificar_url(v));
    let (Some(de), Some(ate)) = (valor("de"), valor("ate")) else {
        return resposta(400, "text/plain", b"faltou de/ate".to_vec());
    };
    match (data_iso(&de), data_iso(&ate)) {
        (Ok(a), Ok(b)) if b > a && b - a <= chrono::Duration::hours(2) => match nucleo::gravacoes::audio_do_periodo(a, b) {
            Ok((wav, _)) => resposta(200, "audio/wav", wav),
            Err(e) => resposta(404, "text/plain", format!("{e:#}").into_bytes()),
        },
        _ => resposta(400, "text/plain", b"periodo invalido".to_vec()),
    }
}

// ---------------------------------------------------------------------------------------------

fn iniciar_log() {
    let pasta = pasta_dados();
    let _ = std::fs::create_dir_all(&pasta);
    let caminho = pasta.join("captura.log");
    if std::fs::metadata(&caminho).map(|m| m.len() > 5 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(&caminho, pasta.join("captura.log.old"));
    }
    let filtro = env_logger::Env::default().default_filter_or("info,ort=warn,tao=warn,wry=warn");
    let mut b = env_logger::Builder::from_env(filtro);
    if let Ok(arq) = std::fs::OpenOptions::new().create(true).append(true).open(&caminho) {
        b.target(env_logger::Target::Pipe(Box::new(arq)));
    }
    b.init();
}

fn config_inicial() -> Config {
    let mut c = Config::carregar();
    if c.token.is_empty() {
        // desenvolvimento: o token do .env do cérebro (MEMORIA_ENV aponta para ele, ou ..\cerebro\.env)
        let env = std::env::var_os("MEMORIA_ENV")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("../cerebro/.env"));
        if let Some(t) = Config::token_de_env(&env) {
            c.token = t;
        }
    }
    c
}

fn main() {
    iniciar_log();
    let atalho_painel = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyM);
    let atalho_privado = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyP);

    let resultado = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("gravacao", |_ctx, req, responder| {
            let uri = req.uri().to_string();
            std::thread::spawn(move || responder.respond(responder_gravacao(&uri)));
        })
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| mostrar_painel(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, atalho, ev| {
                    if ev.state() != ShortcutState::Pressed {
                        return;
                    }
                    if atalho == &atalho_painel {
                        mostrar_painel(app);
                    } else if atalho == &atalho_privado {
                        let novo = !app.state::<App>().estado.privado.load(Ordering::Relaxed);
                        if let Err(e) = aplicar(app, "privado", novo) {
                            log::warn!("atalho do modo privado: {e}");
                        }
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            situacao,
            alternar,
            configurar,
            hoje,
            painel,
            agenda,
            resumo_dia,
            perguntar,
            segmento,
            microfones,
            escolher_microfone,
            nivel_mic,
            voz_situacao,
            cadastrar_voz,
            testar_voz,
            apagar_voz,
            pessoas_voz,
            cadastrar_pessoa,
            apagar_pessoa,
            vozes_sugeridas,
            amostra_voz,
            nomear_voz,
            descartar_voz,
            gravacao,
            salvar_gravacao,
            apagar_gravacao
        ])
        .setup(move |app| {
            let cfg = config_inicial();
            let captura = Captura::iniciar(cfg.clone())?;
            let h = app.handle();

            let autostart = h.autolaunch().is_enabled().unwrap_or(false);
            let itens = Itens {
                status: MenuItem::with_id(h, "status", captura.estado.resumo(), false, None::<&str>)?,
                mic: CheckMenuItem::with_id(h, "mic", "Microfone", true, cfg.mic_ativo, None::<&str>)?,
                sistema: CheckMenuItem::with_id(h, "sistema", "Áudio do sistema (chamadas)", true, cfg.sistema_ativo, None::<&str>)?,
                tela: CheckMenuItem::with_id(h, "tela", "Tela", true, cfg.tela_ativa, None::<&str>)?,
                privado: CheckMenuItem::with_id(h, "privado", "Modo privado", true, false, Some("Ctrl+Alt+P"))?,
                ambiente: CheckMenuItem::with_id(h, "ambiente", "Conversas com a minha voz", true, cfg.modo_mic == ModoMic::Ambiente, None::<&str>)?,
                tudo: CheckMenuItem::with_id(h, "tudo", "Tudo ao meu redor", true, cfg.modo_mic == ModoMic::Sempre, None::<&str>)?,
                autostart: CheckMenuItem::with_id(h, "autostart", "Iniciar com o Windows", true, autostart, None::<&str>)?,
            };
            let painel = MenuItem::with_id(h, "painel", "Abrir painel", true, Some("Ctrl+Alt+M"))?;
            let sair_item = MenuItem::with_id(h, "sair", "Sair", true, None::<&str>)?;
            let menu = Menu::with_items(
                h,
                &[
                    &itens.status,
                    &PredefinedMenuItem::separator(h)?,
                    &itens.mic,
                    &itens.sistema,
                    &itens.tela,
                    &PredefinedMenuItem::separator(h)?,
                    &itens.ambiente,
                    &itens.tudo,
                    &PredefinedMenuItem::separator(h)?,
                    &itens.privado,
                    &painel,
                    &PredefinedMenuItem::separator(h)?,
                    &itens.autostart,
                    &sair_item,
                ],
            )?;

            TrayIconBuilder::with_id("principal")
                .icon(Image::from_bytes(ICONE)?)
                .tooltip("Memória Ambiente")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| {
                    let id = ev.id().as_ref().to_string();
                    let marcado = |app: &AppHandle, id: &str| {
                        let s = app.state::<App>();
                        let item = match id {
                            "mic" => &s.itens.mic,
                            "sistema" => &s.itens.sistema,
                            "tela" => &s.itens.tela,
                            "privado" => &s.itens.privado,
                            "ambiente" => &s.itens.ambiente,
                            "tudo" => &s.itens.tudo,
                            _ => &s.itens.autostart,
                        };
                        item.is_checked().unwrap_or(false)
                    };
                    match id.as_str() {
                        "painel" => mostrar_painel(app),
                        "sair" => sair(app),
                        "mic" | "sistema" | "tela" | "privado" | "ambiente" | "tudo" | "autostart" => {
                            // o Windows já inverteu a marca ao clicar: ela é o novo valor
                            let novo = marcado(app, &id);
                            if let Err(e) = aplicar(app, &id, novo) {
                                log::warn!("{id}: {e}");
                            }
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        mostrar_painel(tray.app_handle());
                    }
                })
                .build(app)?;

            for a in [atalho_painel, atalho_privado] {
                if let Err(e) = app.global_shortcut().register(a) {
                    log::warn!("atalho {a:?} indisponível (outro app já usa): {e}");
                }
            }

            if let Some(w) = app.get_webview_window("painel") {
                let w2 = w.clone();
                w.on_window_event(move |ev| {
                    if let WindowEvent::CloseRequested { api, .. } = ev {
                        api.prevent_close();
                        let _ = w2.hide();
                    }
                });
            }

            app.manage(App {
                estado: captura.estado.clone(),
                fila: captura.fila.clone(),
                captura: Mutex::new(Some(captura)),
                itens,
            });

            // status do menu e da dica do ícone a cada 3 s
            let h2 = h.clone();
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(3));
                    if h2.state::<App>().estado.deve_parar() {
                        break;
                    }
                    atualizar_status(&h2);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!());
    if let Err(e) = resultado {
        log::error!("a bandeja não abriu: {e}");
    }
}

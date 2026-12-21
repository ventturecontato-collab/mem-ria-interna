//! Ver: por evento, e só o texto sobrevive.
//! Eventos: troca de foco, pausa na digitação/rolagem (ocioso ≥ 1,5 s depois de atividade), cópia; teto 1/s.
//! Texto: 1º árvore UI Automation (exato e barato, orçamento 300 ms); 2º Windows.Media.Ocr (pt-BR) quando a
//! árvore não tem texto. O frame vira texto na memória e morre (nunca vai para o disco).
//! Privacidade: apps, títulos e sites vetados, campos de senha (IsPassword) e a nossa própria janela.

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use chrono::Local;
use serde_json::json;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS,
    DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::UI::Accessibility::*;
use windows::core::{HSTRING, Interface};

use crate::config::Config;
use crate::estado::{Estado, JanelaAtiva};
use crate::fila::{Fila, Tipo};
use crate::win::{self, Foco};

const ORCAMENTO_UIA: Duration = Duration::from_millis(300);
const MAX_NOS_UIA: usize = 4000;
const MAX_CARACTERES: usize = 20_000;
const MIN_TEXTO_UIA: usize = 40;
const NAVEGADORES: &[&str] = &["chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe"];

#[derive(Debug, Clone)]
pub struct Leitura {
    pub texto: Vec<String>,
    pub url: Option<String>,
    pub fonte: &'static str,
}

/// Motivo do veto, se a janela não pode ser capturada.
pub fn vetada(cfg: &Config, foco: &Foco, url: Option<&str>) -> Option<String> {
    let proc_ = foco.processo.to_lowercase();
    if cfg.apps_vetados.iter().any(|a| proc_ == a.to_lowercase()) {
        return Some(format!("app vetado ({proc_})"));
    }
    let titulo = foco.titulo.to_lowercase();
    if let Some(t) = cfg.titulos_vetados.iter().find(|t| titulo.contains(&t.to_lowercase())) {
        return Some(format!("título vetado ({t})"));
    }
    if let Some(u) = url {
        let u = u.to_lowercase();
        let dominio = u.split("://").nth(1).unwrap_or(&u).split(['/', '?', '#']).next().unwrap_or("");
        if let Some(s) = cfg.sites_vetados.iter().find(|s| dominio == s.as_str() || dominio.ends_with(&format!(".{s}"))) {
            return Some(format!("site vetado ({s})"));
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// UI Automation
// ---------------------------------------------------------------------------------------------

pub struct Uia {
    auto: IUIAutomation,
    walker: IUIAutomationTreeWalker,
}

fn parece_url(s: &str) -> bool {
    !s.contains(' ') && s.contains('.') && s.len() > 3 && s.len() < 2048
}

impl Uia {
    pub fn novo() -> anyhow::Result<Uia> {
        unsafe {
            let auto: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
            let walker = auto.ControlViewWalker()?;
            Ok(Uia { auto, walker })
        }
    }

    pub fn ler(&self, foco: &Foco) -> anyhow::Result<Leitura> {
        let inicio = Instant::now();
        let navegador = NAVEGADORES.contains(&foco.processo.as_str());
        let mut linhas: Vec<String> = vec![];
        let mut vistas = HashSet::new();
        let mut url = None;
        let mut total = 0usize;
        unsafe {
            let raiz = self.auto.ElementFromHandle(win::hwnd(foco.hwnd))?;
            let mut pilha: Vec<IUIAutomationElement> = vec![raiz];
            let mut nos = 0;
            while let Some(el) = pilha.pop() {
                nos += 1;
                if nos > MAX_NOS_UIA || inicio.elapsed() > ORCAMENTO_UIA || total > MAX_CARACTERES {
                    break;
                }
                let tipo = el.CurrentControlType().unwrap_or(UIA_CONTROLTYPE_ID(0));
                let texto: Option<String> = if tipo == UIA_EditControlTypeId || tipo == UIA_DocumentControlTypeId {
                    if el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(true) {
                        None // campo de senha: nunca lido
                    } else {
                        let v = el
                            .GetCurrentPattern(UIA_ValuePatternId)
                            .ok()
                            .and_then(|p| p.cast::<IUIAutomationValuePattern>().ok())
                            .and_then(|p| p.CurrentValue().ok())
                            .map(|b| b.to_string());
                        match v {
                            Some(v) if navegador && url.is_none() && tipo == UIA_EditControlTypeId && parece_url(&v) => {
                                url = Some(if v.contains("://") { v } else { format!("https://{v}") });
                                None
                            }
                            outro => outro,
                        }
                    }
                } else if tipo == UIA_TextControlTypeId
                    || tipo == UIA_ListItemControlTypeId
                    || tipo == UIA_DataItemControlTypeId
                    || tipo == UIA_HyperlinkControlTypeId
                {
                    el.CurrentName().ok().map(|b| b.to_string())
                } else {
                    None
                };
                if let Some(t) = texto {
                    for l in t.lines().map(str::trim).filter(|l| l.chars().count() > 1 && !l.starts_with("http")) {
                        if vistas.insert(l.to_string()) {
                            total += l.len();
                            linhas.push(l.to_string());
                        }
                    }
                }
                // filhos na ordem de leitura: empilha do último para o primeiro
                let mut filhos = vec![];
                let mut filho = self.walker.GetFirstChildElement(&el).ok();
                while let Some(f) = filho {
                    filho = self.walker.GetNextSiblingElement(&f).ok();
                    filhos.push(f);
                }
                pilha.extend(filhos.into_iter().rev());
            }
        }
        Ok(Leitura { texto: linhas, url, fonte: "uia" })
    }
}

// ---------------------------------------------------------------------------------------------
// Captura do frame (GDI) + dHash + OCR do Windows
// ---------------------------------------------------------------------------------------------

pub struct Frame {
    pub largura: i32,
    pub altura: i32,
    pub bgra: Vec<u8>,
}

/// Copia o retângulo da janela da tela (o que está visível; conteúdo com DRM sai preto).
pub fn capturar_janela(hwnd: isize) -> Option<Frame> {
    let (x, y, w, h) = win::retangulo(hwnd)?;
    if w < 50 || h < 50 {
        return None;
    }
    unsafe {
        let tela = GetDC(None);
        let mem = CreateCompatibleDC(Some(tela));
        let bmp = CreateCompatibleBitmap(tela, w, h);
        let antigo = SelectObject(mem, bmp.into());
        let ok = BitBlt(mem, 0, 0, w, h, Some(tela), x, y, SRCCOPY).is_ok();
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // de cima para baixo
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        let linhas = GetDIBits(mem, bmp, 0, h as u32, Some(bgra.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
        SelectObject(mem, antigo);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, tela);
        if !ok || linhas == 0 {
            return None;
        }
        Some(Frame { largura: w, altura: h, bgra })
    }
}

/// dHash 64 bits (9×8 em tons de cinza)
pub fn dhash(f: &Frame) -> u64 {
    let cinza = |x: i32, y: i32| -> u32 {
        let px = ((x.min(f.largura - 1) + y.min(f.altura - 1) * f.largura) * 4) as usize;
        let (b, g, r) = (f.bgra[px] as u32, f.bgra[px + 1] as u32, f.bgra[px + 2] as u32);
        (r * 299 + g * 587 + b * 114) / 1000
    };
    let mut h = 0u64;
    for y in 0..8 {
        for x in 0..8 {
            let a = cinza(x * f.largura / 9, y * f.altura / 8);
            let b = cinza((x + 1) * f.largura / 9, y * f.altura / 8);
            h = (h << 1) | (a > b) as u64;
        }
    }
    h
}

pub fn distancia(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

pub struct Ocr {
    motor: OcrEngine,
    pub idioma: String,
}

impl Ocr {
    pub fn novo() -> anyhow::Result<Ocr> {
        let pt = Language::CreateLanguage(&HSTRING::from("pt-BR"))?;
        let (motor, idioma) = if OcrEngine::IsLanguageSupported(&pt).unwrap_or(false) {
            (OcrEngine::TryCreateFromLanguage(&pt)?, "pt-BR".to_string())
        } else {
            log::warn!("OCR pt-BR não instalado no Windows (Configurações > Idioma > Português (Brasil) > OCR); usando o idioma do perfil");
            (OcrEngine::TryCreateFromUserProfileLanguages()?, "perfil".to_string())
        };
        Ok(Ocr { motor, idioma })
    }

    pub fn ler(&self, f: &Frame) -> anyhow::Result<Vec<String>> {
        let max = OcrEngine::MaxImageDimension()? as i32;
        let reduzido;
        let frame = if f.largura > max || f.altura > max {
            reduzido = reduzir(f, 2);
            &reduzido
        } else {
            f
        };
        let escritor = DataWriter::new()?;
        escritor.WriteBytes(&frame.bgra)?;
        let buffer = escritor.DetachBuffer()?;
        let bmp = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, frame.largura, frame.altura)?;
        let resultado = self.motor.RecognizeAsync(&bmp)?.join()?;
        let mut linhas = vec![];
        for l in resultado.Lines()? {
            let t = l.Text()?.to_string();
            if t.trim().chars().count() > 1 {
                linhas.push(t.trim().to_string());
            }
        }
        Ok(linhas)
    }
}

fn reduzir(f: &Frame, fator: i32) -> Frame {
    let (w, h) = (f.largura / fator, f.altura / fator);
    let mut bgra = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let o = ((x * fator + y * fator * f.largura) * 4) as usize;
            let d = ((x + y * w) * 4) as usize;
            bgra[d..d + 4].copy_from_slice(&f.bgra[o..o + 4]);
        }
    }
    Frame { largura: w, altura: h, bgra }
}

// ---------------------------------------------------------------------------------------------
// Laço da tela
// ---------------------------------------------------------------------------------------------

fn hash_linha(s: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.trim().to_lowercase().hash(&mut h);
    h.finish()
}

/// Memória curta por janela: só as linhas novas sobem (o "SimHash por janela" do desenho, por linha exata).
#[derive(Default)]
pub struct Memoria {
    por_janela: HashMap<String, HashSet<u64>>,
    ordem: VecDeque<String>,
    frames: HashMap<isize, u64>,
}

impl Memoria {
    pub fn novas(&mut self, chave: &str, linhas: &[String]) -> Vec<String> {
        if !self.por_janela.contains_key(chave) {
            if self.ordem.len() >= 200 {
                if let Some(velha) = self.ordem.pop_front() {
                    self.por_janela.remove(&velha);
                }
            }
            self.ordem.push_back(chave.to_string());
        }
        let vistas = self.por_janela.entry(chave.to_string()).or_default();
        linhas.iter().filter(|l| vistas.insert(hash_linha(l))).cloned().collect()
    }

    /// true se o frame é praticamente igual ao último desta janela (dHash ≤ 5)
    pub fn frame_repetido(&mut self, hwnd: isize, hash: u64) -> bool {
        let repetido = self.frames.get(&hwnd).is_some_and(|&h| distancia(h, hash) <= 5);
        self.frames.insert(hwnd, hash);
        repetido
    }
}

pub fn ler_janela(uia: &Uia, ocr: Option<&Ocr>, foco: &Foco, memoria: &mut Memoria) -> Option<Leitura> {
    let mut leitura = match uia.ler(foco) {
        Ok(l) => l,
        Err(e) => {
            log::debug!("UIA falhou em {}: {e}", foco.processo);
            Leitura { texto: vec![], url: None, fonte: "uia" }
        }
    };
    let chars: usize = leitura.texto.iter().map(|l| l.len()).sum();
    if chars < MIN_TEXTO_UIA {
        // o painel aberto por cima da janela entraria nos pixels: sem OCR enquanto isso (o texto via UIA não é afetado)
        let painel_na_frente = ocr.is_some() && win::painel_sobre(foco.hwnd);
        if let (Some(ocr), false, Some(frame)) = (ocr, painel_na_frente, capturar_janela(foco.hwnd)) {
            if memoria.frame_repetido(foco.hwnd, dhash(&frame)) {
                return None; // frame repetido morre aqui
            }
            match ocr.ler(&frame) {
                Ok(linhas) if !linhas.is_empty() => {
                    leitura.texto = linhas;
                    leitura.fonte = "ocr";
                }
                Ok(_) => {}
                Err(e) => log::debug!("OCR falhou: {e}"),
            }
            // o frame sai de escopo aqui: nunca é gravado
        }
    }
    Some(leitura)
}

pub fn rodar(estado: Arc<Estado>, fila: Arc<Fila>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let uia = match Uia::novo() {
        Ok(u) => u,
        Err(e) => {
            estado.registrar_erro(format!("[tela] UI Automation indisponível: {e}"));
            return;
        }
    };
    let ocr = Ocr::novo().map_err(|e| estado.registrar_erro(format!("[tela] OCR indisponível: {e}"))).ok();
    if let Some(o) = &ocr {
        log::info!("[tela] OCR do Windows pronto ({})", o.idioma);
    }
    let meu_pid = std::process::id();
    let mut memoria = Memoria::default();
    let mut ultimo_foco: Option<(isize, String)> = None;
    let mut ultima_captura = Instant::now() - Duration::from_secs(10);
    let mut ultimo_clip = win::seq_area_transferencia();
    let mut ocioso_anterior = win::ocioso_ms();
    let mut atividade_pendente = false;

    while !estado.deve_parar() {
        std::thread::sleep(Duration::from_millis(250));
        let cfg = estado.cfg();
        if !cfg.tela_ativa || !estado.capturando() {
            continue;
        }
        let Some(foco) = win::janela_em_foco() else { continue };
        // a nossa janela e as do shell sem título (barra de tarefas, área de trabalho, menus) não contam
        if foco.pid == meu_pid || foco.titulo.trim().is_empty() {
            continue;
        }

        // eventos
        let mudou_foco = ultimo_foco.as_ref() != Some(&(foco.hwnd, foco.titulo.clone()));
        let clip = win::seq_area_transferencia();
        let copiou = clip != ultimo_clip;
        ultimo_clip = clip;
        let ocioso = win::ocioso_ms();
        if ocioso < ocioso_anterior {
            atividade_pendente = true; // houve tecla, clique ou rolagem
        }
        ocioso_anterior = ocioso;
        let pausa_depois_de_atividade = atividade_pendente && ocioso >= 1500;
        if !(mudou_foco || copiou || pausa_depois_de_atividade) || ultima_captura.elapsed() < Duration::from_secs(1) {
            continue;
        }
        ultima_captura = Instant::now();
        atividade_pendente = false;
        ultimo_foco = Some((foco.hwnd, foco.titulo.clone()));

        if let Some(motivo) = vetada(&cfg, &foco, None) {
            atualizar_janela(&estado, &foco, None, true);
            log::debug!("[tela] {motivo}: nada registrado");
            continue;
        }
        let Some(leitura) = ler_janela(&uia, ocr.as_ref(), &foco, &mut memoria) else { continue };
        if let Some(motivo) = vetada(&cfg, &foco, leitura.url.as_deref()) {
            atualizar_janela(&estado, &foco, None, true);
            log::debug!("[tela] {motivo}: nada registrado");
            continue;
        }
        atualizar_janela(&estado, &foco, leitura.url.clone(), false);
        let chave = format!("{}|{}", foco.processo, foco.titulo);
        let novas = memoria.novas(&chave, &leitura.texto);
        if novas.is_empty() {
            continue;
        }
        let agora = Local::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, false);
        let obs = json!({
            "id": uuid::Uuid::now_v7().to_string(),
            "canal": "tela",
            "ts_inicio": agora,
            "ts_fim": agora,
            "app": win::nome_app(&foco.processo),
            "titulo": win::cortar(&foco.titulo, 300),
            "url": leitura.url.as_deref().map(|u| win::cortar(u, 1500)),
            "texto": novas.join("\n"),
            "meta": { "processo": foco.processo, "fonte": leitura.fonte, "linhas": novas.len() },
        });
        match fila.por(Tipo::Observacoes, &obs.to_string(), &[]) {
            Ok(_) => {
                estado.registros_tela.fetch_add(1, Ordering::Relaxed);
                log::info!(
                    "[tela] {} · \"{}\" · {} linha(s) novas via {}",
                    win::nome_app(&foco.processo),
                    foco.titulo.chars().take(60).collect::<String>(),
                    novas.len(),
                    leitura.fonte
                );
            }
            Err(e) => estado.registrar_erro(format!("fila: {e}")),
        }
    }
}

fn atualizar_janela(estado: &Estado, foco: &Foco, url: Option<String>, vetada: bool) {
    *estado.janela.lock().unwrap() = JanelaAtiva {
        processo: foco.processo.clone(),
        titulo: if vetada { String::new() } else { foco.titulo.clone() },
        url: if vetada { None } else { url },
    };
}

#[cfg(test)]
mod testes {
    use super::*;

    fn foco(processo: &str, titulo: &str) -> Foco {
        Foco { hwnd: 1, pid: 1, processo: processo.into(), titulo: titulo.into() }
    }

    #[test]
    fn listas_de_privacidade() {
        let c = Config::default();
        assert!(vetada(&c, &foco("1password.exe", "Cofre"), None).is_some());
        assert!(vetada(&c, &foco("chrome.exe", "Nova guia - Google Chrome (Incognito)"), None).is_some());
        assert!(vetada(&c, &foco("msedge.exe", "Ventture Health - Agenda"), None).is_some());
        assert!(vetada(&c, &foco("chrome.exe", "Receita"), Some("https://www.gov.br/receita")).is_some());
        assert!(vetada(&c, &foco("chrome.exe", "Login"), Some("https://internetbanking.itau.com.br/x")).is_some());
        assert!(vetada(&c, &foco("chrome.exe", "pgvector"), Some("https://github.com/pgvector")).is_none());
        // "gov.br" não pode vetar "abcgov.br"
        assert!(vetada(&c, &foco("chrome.exe", "x"), Some("https://abcgov.br/")).is_none());
    }

    #[test]
    fn so_linhas_novas() {
        let mut m = Memoria::default();
        let a = vec!["linha 1".to_string(), "linha 2".to_string()];
        assert_eq!(m.novas("x", &a).len(), 2);
        let b = vec!["linha 2".to_string(), "linha 3".to_string()];
        assert_eq!(m.novas("x", &b), vec!["linha 3".to_string()]);
    }

    #[test]
    fn dhash_detecta_repeticao() {
        let f = Frame { largura: 90, altura: 80, bgra: (0..90 * 80 * 4).map(|i| (i % 251) as u8).collect() };
        let mut m = Memoria::default();
        assert!(!m.frame_repetido(7, dhash(&f)));
        assert!(m.frame_repetido(7, dhash(&f)));
    }
}

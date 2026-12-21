//! A regra do interlocutor: reconhecer a voz do dono no próprio PC.
//!
//! Modelo: WeSpeaker ResNet34-LM (VoxCeleb, CC-BY-4.0), ONNX, embedding de 256 dimensões.
//! Entrada: fbank Kaldi de 80 bandas (25 ms / 10 ms, janela Hamming, sem dither, áudio em escala int16)
//! com a média de cada banda subtraída (CMN) — o mesmo que o WeSpeaker usa no treino.
//!
//! O cadastro guarda só o vetor da voz (minha_voz.json), nunca o áudio.
//! Em cada trecho do microfone, janelas de 1,5 s são comparadas com esse vetor: o trecho é dividido em turnos
//! "Eu" / nome de uma pessoa cadastrada (vozes_pessoas.json) / "outra pessoa", e cada turno vai separado para a
//! transcrição com esse rótulo.

use anyhow::{Context, Result};
use ort::session::Session;
use ort::value::Tensor;
use rustfft::{FftPlanner, num_complex::Complex32};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::config::{pasta_config, pasta_dados};
use crate::vad::{JANELA, TAXA};

pub const BANDAS: usize = 80;
const QUADRO: usize = 400; // 25 ms
const PASSO: usize = 160; // 10 ms
const FFT: usize = 512;
/// janela de comparação e passo (segundos)
pub const JANELA_S: f32 = 1.5;
pub const PASSO_S: f32 = 0.5;
/// turno menor que isso é absorvido pelo vizinho
const TURNO_MIN_S: f32 = 1.0;

pub fn caminho_modelo() -> PathBuf {
    pasta_dados().join("modelos").join("voz_resnet34.onnx")
}

pub fn caminho_perfil() -> PathBuf {
    pasta_config().join("minha_voz.json")
}

// ---------------------------------------------------------------------------------------------
// fbank (compatível com torchaudio.compliance.kaldi.fbank)
// ---------------------------------------------------------------------------------------------

fn mel(f: f32) -> f32 {
    1127.0 * (1.0 + f / 700.0).ln()
}

pub struct Fbank {
    filtros: Vec<Vec<f32>>, // BANDAS × (FFT/2)
    janela: Vec<f32>,
    fft: Arc<dyn rustfft::Fft<f32>>,
}

impl Default for Fbank {
    fn default() -> Self {
        Self::novo()
    }
}

impl Fbank {
    pub fn novo() -> Fbank {
        let n_bins = FFT / 2;
        let largura = TAXA as f32 / FFT as f32;
        let (baixo, alto) = (mel(20.0), mel(TAXA as f32 / 2.0));
        let delta = (alto - baixo) / (BANDAS as f32 + 1.0);
        let filtros = (0..BANDAS)
            .map(|b| {
                let (esq, centro, dir) = (baixo + b as f32 * delta, baixo + (b as f32 + 1.0) * delta, baixo + (b as f32 + 2.0) * delta);
                (0..n_bins)
                    .map(|i| {
                        let m = mel(largura * i as f32);
                        let sobe = (m - esq) / (centro - esq);
                        let desce = (dir - m) / (dir - centro);
                        sobe.min(desce).max(0.0)
                    })
                    .collect()
            })
            .collect();
        let janela = (0..QUADRO)
            .map(|i| 0.54 - 0.46 * (2.0 * std::f32::consts::PI * i as f32 / (QUADRO as f32 - 1.0)).cos())
            .collect();
        let fft = FftPlanner::new().plan_fft_forward(FFT);
        Fbank { filtros, janela, fft }
    }

    /// Quadros × 80, já com CMN. Áudio em [-1, 1] a 16 kHz.
    pub fn calcular(&self, amostras: &[f32]) -> Vec<[f32; BANDAS]> {
        if amostras.len() < QUADRO {
            return vec![];
        }
        let n = 1 + (amostras.len() - QUADRO) / PASSO;
        let mut saida = Vec::with_capacity(n);
        let mut buf = vec![Complex32::new(0.0, 0.0); FFT];
        let mut quadro = [0f32; QUADRO];
        for q in 0..n {
            let ini = q * PASSO;
            for (i, v) in quadro.iter_mut().enumerate() {
                *v = amostras[ini + i] * 32768.0;
            }
            let media = quadro.iter().sum::<f32>() / QUADRO as f32;
            quadro.iter_mut().for_each(|v| *v -= media);
            // pré-ênfase 0,97 (a primeira amostra usa ela mesma como anterior)
            for i in (1..QUADRO).rev() {
                quadro[i] -= 0.97 * quadro[i - 1];
            }
            quadro[0] -= 0.97 * quadro[0];
            for (i, c) in buf.iter_mut().enumerate() {
                *c = Complex32::new(if i < QUADRO { quadro[i] * self.janela[i] } else { 0.0 }, 0.0);
            }
            self.fft.process(&mut buf);
            let potencia: Vec<f32> = buf[..FFT / 2].iter().map(|c| c.norm_sqr()).collect();
            let mut linha = [0f32; BANDAS];
            for (b, f) in self.filtros.iter().enumerate() {
                let e: f32 = f.iter().zip(&potencia).map(|(w, p)| w * p).sum();
                linha[b] = e.max(f32::EPSILON).ln();
            }
            saida.push(linha);
        }
        // CMN
        let mut medias = [0f32; BANDAS];
        for l in &saida {
            for (m, v) in medias.iter_mut().zip(l) {
                *m += v;
            }
        }
        medias.iter_mut().for_each(|m| *m /= n as f32);
        for l in saida.iter_mut() {
            for (v, m) in l.iter_mut().zip(&medias) {
                *v -= m;
            }
        }
        saida
    }
}

// ---------------------------------------------------------------------------------------------
// Modelo
// ---------------------------------------------------------------------------------------------

pub struct Voz {
    sessao: Session,
    entrada: String,
    saida: String,
    fbank: Fbank,
}

pub fn cosseno(a: &[f32], b: &[f32]) -> f32 {
    let (mut ab, mut aa, mut bb) = (0f32, 0f32, 0f32);
    for (x, y) in a.iter().zip(b) {
        ab += x * y;
        aa += x * x;
        bb += y * y;
    }
    if aa == 0.0 || bb == 0.0 { 0.0 } else { ab / (aa.sqrt() * bb.sqrt()) }
}

fn normalizar(v: &mut [f32]) {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        v.iter_mut().for_each(|x| *x /= n);
    }
}

impl Voz {
    pub fn carregar(modelo: &Path) -> Result<Voz> {
        let env = crate::onnx::ambiente()?;
        let sessao = Session::builder(&env)?
            .with_intra_threads(2)
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .commit_from_file(modelo)
            .with_context(|| format!("modelo de voz em {}", modelo.display()))?;
        let entrada = sessao.inputs().first().map(|i| i.name().to_string()).context("modelo sem entrada")?;
        let saida = sessao.outputs().first().map(|i| i.name().to_string()).context("modelo sem saída")?;
        Ok(Voz { sessao, entrada, saida, fbank: Fbank::novo() })
    }

    pub fn descrever(&self) -> String {
        let e: Vec<String> = self.sessao.inputs().iter().map(|i| format!("{}: {:?}", i.name(), i.dtype())).collect();
        let s: Vec<String> = self.sessao.outputs().iter().map(|i| format!("{}: {:?}", i.name(), i.dtype())).collect();
        format!("entradas [{}] saídas [{}]", e.join(", "), s.join(", "))
    }

    /// Um vetor de voz (normalizado) para cada pedaço; os pedaços de um lote precisam ter o mesmo tamanho.
    pub fn vetores(&mut self, pedacos: &[&[f32]]) -> Result<Vec<Vec<f32>>> {
        if pedacos.is_empty() {
            return Ok(vec![]);
        }
        let feats: Vec<Vec<[f32; BANDAS]>> = pedacos.iter().map(|p| self.fbank.calcular(p)).collect();
        let t = feats[0].len();
        anyhow::ensure!(t > 0 && feats.iter().all(|f| f.len() == t), "pedaços de tamanhos diferentes ou curtos demais");
        let mut dados = Vec::with_capacity(pedacos.len() * t * BANDAS);
        for f in &feats {
            for l in f {
                dados.extend_from_slice(l);
            }
        }
        let x = Tensor::from_array(([pedacos.len(), t, BANDAS], dados))?;
        let saidas = self.sessao.run(ort::inputs![self.entrada.as_str() => x])?;
        let (forma, v) = saidas[self.saida.as_str()].try_extract_tensor::<f32>()?;
        let dim = *forma.last().context("saída sem forma")? as usize;
        Ok(v.chunks_exact(dim)
            .map(|c| {
                let mut e = c.to_vec();
                normalizar(&mut e);
                e
            })
            .collect())
    }

    pub fn vetor(&mut self, amostras: &[f32]) -> Result<Vec<f32>> {
        Ok(self.vetores(&[amostras])?.remove(0))
    }
}

// ---------------------------------------------------------------------------------------------
// Perfil (a voz do dono)
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Perfil {
    pub vetor: Vec<f32>,
    /// quanto as janelas do cadastro concordam entre si (0–1): abaixo de ~0,6 vale regravar
    pub consistencia: f32,
    pub segundos_de_fala: f32,
    /// limiar calibrado no cadastro: abaixo dele, uma janela de 1,5 s não é a sua voz
    #[serde(default = "limiar_padrao")]
    pub limiar: f32,
    pub criado_em: String,
    pub modelo: String,
}

fn limiar_padrao() -> f32 {
    0.45
}

pub fn carregar_perfil() -> Option<Perfil> {
    serde_json::from_str(&std::fs::read_to_string(caminho_perfil()).ok()?).ok()
}

pub fn salvar_perfil(p: &Perfil) -> Result<()> {
    std::fs::create_dir_all(pasta_config())?;
    std::fs::write(caminho_perfil(), serde_json::to_string(p)?)?;
    Ok(())
}

pub fn apagar_perfil() -> Result<()> {
    match std::fs::remove_file(caminho_perfil()) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// Só as partes com fala (VAD Silero, se houver; senão tudo).
pub fn so_fala(amostras: &[f32]) -> Vec<f32> {
    let mut vad = crate::vad::criar(&crate::config::caminho_modelo_vad());
    let mut saida = Vec::with_capacity(amostras.len());
    for j in amostras.chunks_exact(JANELA) {
        if vad.prob(j) >= 0.5 {
            saida.extend_from_slice(j);
        }
    }
    saida
}

pub(crate) fn janelas(amostras: &[f32], tam: usize, passo: usize) -> Vec<&[f32]> {
    if amostras.len() < tam {
        return vec![];
    }
    (0..=(amostras.len() - tam) / passo).map(|i| &amostras[i * passo..i * passo + tam]).collect()
}

/// Cadastro: a fala (de ~30 s gravados) vira o vetor médio de janelas de 3 s.
pub fn criar_perfil(voz: &mut Voz, gravacao: &[f32]) -> Result<Perfil> {
    let fala = so_fala(gravacao);
    let segundos = fala.len() as f32 / TAXA as f32;
    anyhow::ensure!(segundos >= 10.0, "só {segundos:.0} s de fala detectados: leia o texto em voz alta, perto do microfone, por 30 s");
    let tam = 3 * TAXA;
    let js = janelas(&fala, tam, tam / 2);
    let mut vetores = vec![];
    for lote in js.chunks(16) {
        vetores.extend(voz.vetores(lote)?);
    }
    let mut media = vec![0f32; vetores[0].len()];
    for v in &vetores {
        for (m, x) in media.iter_mut().zip(v) {
            *m += x;
        }
    }
    normalizar(&mut media);
    let consistencia = vetores.iter().map(|v| cosseno(v, &media)).sum::<f32>() / vetores.len() as f32;
    // calibração: janelas de 1,5 s (o tamanho usado na captura) da sua própria fala contra o perfil;
    // o limiar fica um pouco abaixo das 10% piores, dentro de 0,30–0,60
    let curto = (JANELA_S * TAXA as f32) as usize;
    let mut sims = vec![];
    for lote in janelas(&fala, curto, curto / 2).chunks(32) {
        for v in voz.vetores(lote)? {
            sims.push(cosseno(&v, &media));
        }
    }
    sims.sort_by(f32::total_cmp);
    let p10 = sims.get(sims.len() / 10).copied().unwrap_or(0.5);
    let limiar = (p10 - 0.1).clamp(0.30, 0.60);
    Ok(Perfil {
        vetor: media,
        consistencia,
        segundos_de_fala: segundos,
        limiar,
        criado_em: chrono::Local::now().to_rfc3339(),
        modelo: "wespeaker-voxceleb-resnet34-LM".into(),
    })
}

// ---------------------------------------------------------------------------------------------
// Vozes de outras pessoas (cadastradas por nome, com a autorização delas)
// ---------------------------------------------------------------------------------------------

pub fn caminho_pessoas() -> PathBuf {
    pasta_config().join("vozes_pessoas.json")
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Pessoa {
    pub nome: String,
    #[serde(flatten)]
    pub perfil: Perfil,
}

/// rótulos que o sistema já usa: uma pessoa não pode se chamar assim
const RESERVADOS: [&str; 5] = ["eu", "outra pessoa", "os outros", "ambiente", "desconhecido"];
/// dois perfis acima disso são a mesma voz (pessoas diferentes ficam bem abaixo com este modelo)
const MESMA_VOZ: f32 = 0.7;

pub fn carregar_pessoas() -> Vec<Pessoa> {
    std::fs::read_to_string(caminho_pessoas()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn salvar_pessoas(ps: &[Pessoa]) -> Result<()> {
    std::fs::create_dir_all(pasta_config())?;
    std::fs::write(caminho_pessoas(), serde_json::to_string(ps)?)?;
    Ok(())
}

/// Nome limpo e válido (1–60 caracteres, sem quebra de linha, sem rótulos reservados).
pub fn validar_nome(nome: &str) -> Result<String> {
    let n = nome.split_whitespace().collect::<Vec<_>>().join(" ");
    anyhow::ensure!(!n.is_empty(), "digite o nome da pessoa");
    anyhow::ensure!(n.chars().count() <= 60, "nome longo demais (máximo 60 letras)");
    anyhow::ensure!(!RESERVADOS.contains(&n.to_lowercase().as_str()), "\"{n}\" é um nome reservado pelo sistema; use outro");
    Ok(n)
}

pub fn apagar_pessoa(nome: &str) -> Result<()> {
    let mut ps = carregar_pessoas();
    let antes = ps.len();
    ps.retain(|p| !p.nome.eq_ignore_ascii_case(nome.trim()));
    anyhow::ensure!(ps.len() < antes, "não há voz cadastrada com o nome \"{nome}\"");
    salvar_pessoas(&ps)
}

/// Uma voz conhecida, pronta para comparar: "Eu" (o dono) e as pessoas cadastradas.
#[derive(Clone, Debug)]
pub struct Referencia {
    pub rotulo: String,
    pub vetor: Vec<f32>,
    pub limiar: f32,
}

/// O dono primeiro (se cadastrado; `limiar_dono` substitui o calibrado), depois as pessoas.
pub fn referencias(limiar_dono: Option<f32>) -> Vec<Referencia> {
    let mut refs = vec![];
    if let Some(p) = carregar_perfil() {
        refs.push(Referencia { rotulo: "Eu".into(), limiar: limiar_dono.unwrap_or(p.limiar), vetor: p.vetor });
    }
    for p in carregar_pessoas() {
        refs.push(Referencia { rotulo: p.nome, limiar: p.perfil.limiar, vetor: p.perfil.vetor });
    }
    refs
}

/// Qual voz conhecida (índice) melhor explica as semelhanças: a de maior folga acima do próprio limiar.
/// None = ninguém passou do limiar (desconhecido). Devolve também a semelhança usada.
pub fn escolher(sims: &[f32], limiares: &[f32]) -> (Option<usize>, f32) {
    let melhor = sims
        .iter()
        .zip(limiares)
        .enumerate()
        .filter(|(_, (s, l))| s >= l)
        .max_by(|a, b| (a.1.0 - a.1.1).total_cmp(&(b.1.0 - b.1.1)));
    match melhor {
        Some((i, (s, _))) => (Some(i), *s),
        None => (None, sims.iter().copied().fold(0.0, f32::max)),
    }
}

// ---------------------------------------------------------------------------------------------
// Turnos de um trecho
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Turno {
    pub inicio: usize, // amostra
    pub fim: usize,
    /// índice da voz conhecida (ver `referencias`); None = "outra pessoa"
    pub quem: Option<usize>,
    /// semelhança média com a voz escolhida (ou a maior, se ninguém foi reconhecido)
    pub semelhanca: f32,
}

impl Turno {
    pub fn rotulo<'a>(&self, refs: &'a [Referencia]) -> &'a str {
        self.quem.and_then(|i| refs.get(i)).map(|r| r.rotulo.as_str()).unwrap_or("outra pessoa")
    }
}

/// Divide o trecho em turnos por quem fala. `probs` = probabilidade de fala por janela de 512 amostras.
pub fn turnos(voz: &mut Voz, refs: &[Referencia], amostras: &[f32], probs: &[f32]) -> Result<Vec<Turno>> {
    let limiares: Vec<f32> = refs.iter().map(|r| r.limiar).collect();
    let comparar = |v: &[f32]| -> Vec<f32> { refs.iter().map(|r| cosseno(v, &r.vetor)).collect() };
    let tam = (JANELA_S * TAXA as f32) as usize;
    let passo = (PASSO_S * TAXA as f32) as usize;
    if amostras.len() <= tam {
        let (quem, semelhanca) = escolher(&comparar(&voz.vetor(amostras)?), &limiares);
        return Ok(vec![Turno { inicio: 0, fim: amostras.len(), quem, semelhanca }]);
    }
    let fala_em = |ini: usize, fim: usize| -> f32 {
        let (a, b) = (ini / JANELA, fim.div_ceil(JANELA).min(probs.len()));
        if b <= a { 1.0 } else { probs[a..b].iter().filter(|p| **p >= 0.5).count() as f32 / (b - a) as f32 }
    };
    let js = janelas(amostras, tam, passo);
    let mut sims: Vec<Option<Vec<f32>>> = vec![None; js.len()];
    let com_fala: Vec<usize> = (0..js.len()).filter(|&i| probs.is_empty() || fala_em(i * passo, i * passo + tam) >= 0.5).collect();
    for lote in com_fala.chunks(32) {
        let pedacos: Vec<&[f32]> = lote.iter().map(|&i| js[i]).collect();
        for (&i, v) in lote.iter().zip(voz.vetores(&pedacos)?) {
            sims[i] = Some(comparar(&v));
        }
    }
    Ok(turnos_de_semelhancas(&sims, amostras.len(), tam, passo, &limiares))
}

/// Parte pura (testável): semelhanças por janela (uma por voz conhecida) → turnos.
pub fn turnos_de_semelhancas(sims: &[Option<Vec<f32>>], total: usize, tam: usize, passo: usize, limiares: &[f32]) -> Vec<Turno> {
    // fatias de `passo` amostras; cada fatia recebe a média (por voz) das janelas que a cobrem
    let n_fatias = total.div_ceil(passo);
    let por_janela = tam / passo;
    let mut fatias: Vec<Option<Vec<f32>>> = (0..n_fatias)
        .map(|k| {
            let cobrem: Vec<&Vec<f32>> = (k.saturating_sub(por_janela - 1)..=k).filter_map(|j| sims.get(j).and_then(|s| s.as_ref())).collect();
            if cobrem.is_empty() {
                return None;
            }
            let mut m = vec![0f32; limiares.len()];
            for s in &cobrem {
                for (a, b) in m.iter_mut().zip(s.iter()) {
                    *a += b;
                }
            }
            m.iter_mut().for_each(|x| *x /= cobrem.len() as f32);
            Some(m)
        })
        .collect();
    // silêncio herda o vizinho (antes; se não houver, depois)
    for k in 1..n_fatias {
        if fatias[k].is_none() {
            fatias[k] = fatias[k - 1].clone();
        }
    }
    for k in (0..n_fatias.saturating_sub(1)).rev() {
        if fatias[k].is_none() {
            fatias[k] = fatias[k + 1].clone();
        }
    }
    let rotulos: Vec<(Option<usize>, f32)> = fatias.iter().map(|s| s.as_ref().map(|v| escolher(v, limiares)).unwrap_or((None, 0.0))).collect();
    // turnos crus
    let mut ts: Vec<Turno> = vec![];
    for (k, (quem, s)) in rotulos.iter().enumerate() {
        let (ini, fim) = (k * passo, ((k + 1) * passo).min(total));
        match ts.last_mut() {
            Some(t) if t.quem == *quem => {
                let n = ((t.fim - t.inicio) / passo) as f32;
                t.semelhanca = (t.semelhanca * n + s) / (n + 1.0);
                t.fim = fim;
            }
            _ => ts.push(Turno { inicio: ini, fim, quem: *quem, semelhanca: *s }),
        }
    }
    // turno curto demais é absorvido pelo vizinho (o anterior, ou o seguinte se for o primeiro)
    let min = (TURNO_MIN_S * TAXA as f32) as usize;
    let mut i = 0;
    while ts.len() > 1 && i < ts.len() {
        if ts[i].fim - ts[i].inicio < min {
            let t = ts.remove(i);
            if i > 0 {
                ts[i - 1].fim = t.fim;
            } else {
                ts[0].inicio = t.inicio;
            }
            // vizinhos iguais se juntam
            let mut j = 1;
            while j < ts.len() {
                if ts[j].quem == ts[j - 1].quem {
                    let t = ts.remove(j);
                    ts[j - 1].fim = t.fim;
                } else {
                    j += 1;
                }
            }
            i = 0;
            continue;
        }
        i += 1;
    }
    ts
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn fbank_tem_forma_certa_e_cmn() {
        let f = Fbank::novo();
        let x: Vec<f32> = (0..TAXA).map(|i| (i as f32 * 0.05).sin() * 0.2 + (i as f32 * 0.31).sin() * 0.05).collect();
        let q = f.calcular(&x);
        assert_eq!(q.len(), 1 + (TAXA - QUADRO) / PASSO); // 98 quadros em 1 s
        let media0: f32 = q.iter().map(|l| l[0]).sum::<f32>() / q.len() as f32;
        assert!(media0.abs() < 1e-3, "CMN deixa a média de cada banda em zero");
        // filtros triangulares cobrem o espectro sem buracos
        assert!(f.filtros.iter().all(|b| b.iter().any(|w| *w > 0.0)));
    }

    #[test]
    fn turnos_separam_eu_e_outro_e_absorvem_curtos() {
        let passo = 8000; // 0,5 s
        let tam = 24000; // 1,5 s
        // 10 s: eu (0–4 s), outro (4–8 s), eu (8–10 s); uma janela "errada" isolada no meio do outro
        let mut sims = vec![];
        for j in 0..18 {
            let t = j as f32 * 0.5;
            sims.push(Some(vec![if t < 3.5 { 0.8 } else if t < 7.5 { if j == 11 { 0.7 } else { 0.1 } } else { 0.8 }]));
        }
        let ts = turnos_de_semelhancas(&sims, 10 * TAXA, tam, passo, &[0.5]);
        let rot: Vec<Option<usize>> = ts.iter().map(|t| t.quem).collect();
        assert_eq!(rot, vec![Some(0), None, Some(0)]);
        assert_eq!(ts.last().unwrap().fim, 10 * TAXA);
        assert!(ts.iter().all(|t| t.fim - t.inicio >= TAXA), "nenhum turno menor que 1 s");
    }

    #[test]
    fn silencio_herda_o_turno_vizinho() {
        let s = || Some(vec![0.9]);
        let sims = vec![s(), s(), None, None, s(), s()];
        let ts = turnos_de_semelhancas(&sims, 4 * TAXA, 24000, 8000, &[0.5]);
        assert_eq!(ts.len(), 1);
        assert_eq!(ts[0].quem, Some(0));
    }

    #[test]
    fn varias_pessoas_cada_uma_no_seu_turno() {
        // vozes conhecidas: 0 = Eu, 1 = João. 12 s: Eu (0–4), João (4–8), desconhecido (8–12)
        let mut sims = vec![];
        for j in 0..22 {
            let t = j as f32 * 0.5;
            sims.push(Some(if t < 3.5 { vec![0.8, 0.2] } else if t < 7.5 { vec![0.25, 0.75] } else { vec![0.1, 0.15] }));
        }
        let ts = turnos_de_semelhancas(&sims, 12 * TAXA, 24000, 8000, &[0.5, 0.45]);
        let refs = vec![
            Referencia { rotulo: "Eu".into(), vetor: vec![], limiar: 0.5 },
            Referencia { rotulo: "João".into(), vetor: vec![], limiar: 0.45 },
        ];
        let rot: Vec<&str> = ts.iter().map(|t| t.rotulo(&refs)).collect();
        assert_eq!(rot, vec!["Eu", "João", "outra pessoa"]);
    }

    #[test]
    fn escolhe_a_maior_folga_e_valida_nomes() {
        // as duas passam do limiar; a 1 tem mais folga
        assert_eq!(escolher(&[0.62, 0.70], &[0.60, 0.50]).0, Some(1));
        assert_eq!(escolher(&[0.2, 0.3], &[0.5, 0.5]), (None, 0.3));
        assert_eq!(validar_nome("  João   Silva ").unwrap(), "João Silva");
        assert!(validar_nome("Eu").is_err());
        assert!(validar_nome("outra pessoa").is_err());
        assert!(validar_nome("   ").is_err());
    }
}

// ---------------------------------------------------------------------------------------------
// Cadastro e teste pelo microfone em uso
// ---------------------------------------------------------------------------------------------

/// Grava `segundos` do microfone que a captura está usando (a thread do mic copia as amostras).
pub fn gravar_do_mic(estado: &crate::estado::Estado, segundos: u64) -> Result<Vec<f32>> {
    let cfg = estado.cfg();
    anyhow::ensure!(cfg.mic_ativo, "ligue o microfone no painel antes de gravar");
    anyhow::ensure!(estado.capturando(), "desligue o modo privado antes de gravar");
    anyhow::ensure!(estado.mic_aberto.lock().unwrap().is_some(), "o microfone ainda não abriu; tente de novo em alguns segundos");
    *estado.gravacao_voz.lock().unwrap() = Some(Vec::with_capacity(segundos as usize * TAXA));
    std::thread::sleep(std::time::Duration::from_secs(segundos));
    let g = estado.gravacao_voz.lock().unwrap().take().unwrap_or_default();
    anyhow::ensure!(g.len() as u64 >= segundos * TAXA as u64 / 2, "o microfone não entregou áudio durante a gravação");
    Ok(g)
}

/// Grava ~30 s, cria e salva o perfil da sua voz (só o vetor; o áudio é descartado).
pub fn cadastrar(estado: &crate::estado::Estado, segundos: u64) -> Result<Perfil> {
    let g = gravar_do_mic(estado, segundos)?;
    let mut v = Voz::carregar(&caminho_modelo())?;
    let p = criar_perfil(&mut v, &g)?;
    salvar_perfil(&p)?;
    log::info!("voz cadastrada: {:.0} s de fala, consistência {:.2}", p.segundos_de_fala, p.consistencia);
    Ok(p)
}

/// Grava ~30 s da voz de outra pessoa (lendo o mesmo texto, com a autorização dela) e salva com o nome.
/// Recusa se a voz for a do dono ou a de outra pessoa já cadastrada com outro nome. Recadastrar o mesmo nome substitui.
pub fn cadastrar_pessoa(estado: &crate::estado::Estado, nome: &str, segundos: u64) -> Result<Pessoa> {
    let nome = validar_nome(nome)?;
    let g = gravar_do_mic(estado, segundos)?;
    let mut v = Voz::carregar(&caminho_modelo())?;
    let perfil = criar_perfil(&mut v, &g)?;
    if let Some(dono) = carregar_perfil() {
        let s = cosseno(&perfil.vetor, &dono.vetor);
        anyhow::ensure!(s < MESMA_VOZ, "essa voz parece a sua (semelhança {s:.2}): peça para {nome} ler o texto");
    }
    let mut ps = carregar_pessoas();
    for p in ps.iter().filter(|p| !p.nome.eq_ignore_ascii_case(&nome)) {
        let s = cosseno(&perfil.vetor, &p.perfil.vetor);
        anyhow::ensure!(s < MESMA_VOZ, "essa voz parece a de {} (semelhança {s:.2}), já cadastrada", p.nome);
    }
    let pessoa = Pessoa { nome: nome.clone(), perfil };
    ps.retain(|p| !p.nome.eq_ignore_ascii_case(&nome));
    ps.push(pessoa.clone());
    ps.sort_by_key(|p| p.nome.to_lowercase());
    salvar_pessoas(&ps)?;
    log::info!(
        "voz de outra pessoa cadastrada: {:.0} s de fala, consistência {:.2} ({} pessoa(s) no total)",
        pessoa.perfil.segundos_de_fala,
        pessoa.perfil.consistencia,
        ps.len()
    );
    Ok(pessoa)
}

/// Acrescenta uma pessoa sem gravar (voz ouvida no ambiente e nomeada pelo dono). Se o nome já existe, vira mais uma
/// referência da mesma pessoa (o microfone de longe soa diferente da gravação lendo o texto).
/// Recusa se a voz for a de outra pessoa já cadastrada com outro nome.
pub fn adicionar_pessoa(pessoa: Pessoa) -> Result<()> {
    let mut ps = carregar_pessoas();
    for p in ps.iter().filter(|p| !p.nome.eq_ignore_ascii_case(&pessoa.nome)) {
        let s = cosseno(&pessoa.perfil.vetor, &p.perfil.vetor);
        anyhow::ensure!(s < MESMA_VOZ, "essa voz parece a de {} (semelhança {s:.2}), já cadastrada", p.nome);
    }
    // mesma grafia do nome que já existe
    let mut pessoa = pessoa;
    if let Some(p) = ps.iter().find(|p| p.nome.eq_ignore_ascii_case(&pessoa.nome)) {
        pessoa.nome = p.nome.clone();
    }
    ps.push(pessoa);
    ps.sort_by_key(|p| p.nome.to_lowercase());
    salvar_pessoas(&ps)
}

/// Resultado do teste "é a voz de <alvo>?": a semelhança com o alvo, o limiar dele, e quem o sistema reconheceria
/// (o alvo, outra voz cadastrada ou "outra pessoa").
#[derive(Serialize, Debug)]
pub struct TesteVoz {
    pub alvo: String,
    pub semelhanca: f32,
    pub limiar: f32,
    pub quem: String,
}

/// Grava alguns segundos e diz se é a voz de `alvo` ("Eu" = o dono, ou o nome de uma pessoa cadastrada).
pub fn testar_voz_de(estado: &crate::estado::Estado, alvo: &str, segundos: u64) -> Result<TesteVoz> {
    let refs = referencias(estado.cfg().limiar_voz);
    let do_alvo = |r: &Referencia| r.rotulo.eq_ignore_ascii_case(alvo.trim());
    anyhow::ensure!(
        refs.iter().any(do_alvo),
        "{}",
        if alvo == "Eu" { "cadastre sua voz primeiro".to_string() } else { format!("não há voz cadastrada para {alvo}") }
    );
    let g = gravar_do_mic(estado, segundos)?;
    let fala = so_fala(&g);
    anyhow::ensure!(fala.len() >= 2 * TAXA, "quase nenhuma fala detectada: fale durante o teste");
    let mut v = Voz::carregar(&caminho_modelo())?;
    let vetor = v.vetor(&fala)?;
    let sims: Vec<f32> = refs.iter().map(|r| cosseno(&vetor, &r.vetor)).collect();
    let limiares: Vec<f32> = refs.iter().map(|r| r.limiar).collect();
    // a pessoa pode ter mais de uma referência (gravada + ouvida no ambiente): vale a de maior folga
    let i = (0..refs.len()).filter(|&k| do_alvo(&refs[k])).max_by(|&a, &b| (sims[a] - limiares[a]).total_cmp(&(sims[b] - limiares[b]))).unwrap();
    let (quem, _) = escolher(&sims, &limiares);
    Ok(TesteVoz {
        alvo: refs[i].rotulo.clone(),
        semelhanca: sims[i],
        limiar: refs[i].limiar,
        quem: quem.map(|k| refs[k].rotulo.clone()).unwrap_or_else(|| "outra pessoa".into()),
    })
}

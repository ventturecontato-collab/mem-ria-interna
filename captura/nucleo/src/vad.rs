//! S0 · Silero VAD (v6.x, ONNX) a 16 kHz: janelas de 512 amostras (32 ms) + 64 de contexto.
//! Sem o modelo, cai num detector por energia (pior, mas a captura não para).

use anyhow::{Context, Result};
use ort::session::Session;
use ort::value::Tensor;
use std::path::Path;

pub const TAXA: usize = 16_000;
pub const JANELA: usize = 512;
const CONTEXTO: usize = 64;

pub trait Vad: Send {
    /// probabilidade de fala (0–1) de uma janela de 512 amostras
    fn prob(&mut self, janela: &[f32]) -> f32;
    fn reiniciar(&mut self);
    fn nome(&self) -> &'static str;
}

pub struct Silero {
    sessao: Session,
    estado: Vec<f32>,
    contexto: Vec<f32>,
}

impl Silero {
    pub fn carregar(modelo: &Path) -> Result<Silero> {
        let env = crate::onnx::ambiente()?;
        let sessao = Session::builder(&env)?
            .with_intra_threads(1)
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .commit_from_file(modelo)
            .with_context(|| format!("modelo VAD em {}", modelo.display()))?;
        Ok(Silero { sessao, estado: vec![0.0; 2 * 128], contexto: vec![0.0; CONTEXTO] })
    }

    pub fn descrever(&self) -> String {
        let e: Vec<String> = self.sessao.inputs().iter().map(|i| format!("{}: {:?}", i.name(), i.dtype())).collect();
        let s: Vec<String> = self.sessao.outputs().iter().map(|i| format!("{}: {:?}", i.name(), i.dtype())).collect();
        format!("entradas [{}] saídas [{}]", e.join(", "), s.join(", "))
    }

    fn rodar(&mut self, janela: &[f32]) -> Result<f32> {
        let mut entrada = Vec::with_capacity(CONTEXTO + JANELA);
        entrada.extend_from_slice(&self.contexto);
        entrada.extend_from_slice(janela);
        self.contexto.copy_from_slice(&janela[JANELA - CONTEXTO..]);

        let x = Tensor::from_array(([1usize, CONTEXTO + JANELA], entrada))?;
        let st = Tensor::from_array(([2usize, 1, 128], self.estado.clone()))?;
        let sr = Tensor::from_array(((), vec![TAXA as i64]))?;
        let saidas = self.sessao.run(ort::inputs!["input" => x, "state" => st, "sr" => sr])?;
        let (_, prob) = saidas["output"].try_extract_tensor::<f32>()?;
        let p = prob.first().copied().unwrap_or(0.0);
        let (_, novo) = saidas["stateN"].try_extract_tensor::<f32>()?;
        self.estado.copy_from_slice(novo);
        Ok(p)
    }
}

impl Vad for Silero {
    fn prob(&mut self, janela: &[f32]) -> f32 {
        match self.rodar(janela) {
            Ok(p) => p,
            Err(e) => {
                log::warn!("VAD falhou: {e}");
                0.0
            }
        }
    }
    fn reiniciar(&mut self) {
        self.estado.fill(0.0);
        self.contexto.fill(0.0);
    }
    fn nome(&self) -> &'static str {
        "silero"
    }
}

/// Plano B: energia RMS com piso adaptativo.
pub struct Energia {
    piso: f32,
}

impl Default for Energia {
    fn default() -> Self {
        Energia { piso: 0.003 }
    }
}

impl Vad for Energia {
    fn prob(&mut self, janela: &[f32]) -> f32 {
        let rms = (janela.iter().map(|x| x * x).sum::<f32>() / janela.len() as f32).sqrt();
        self.piso = if rms < self.piso { rms.max(1e-5) } else { self.piso * 0.999 + rms * 0.001 };
        ((rms / (self.piso * 6.0)) - 0.5).clamp(0.0, 1.0)
    }
    fn reiniciar(&mut self) {}
    fn nome(&self) -> &'static str {
        "energia"
    }
}

pub fn criar(modelo: &Path) -> Box<dyn Vad> {
    match Silero::carregar(modelo) {
        Ok(s) => Box::new(s),
        Err(e) => {
            log::warn!("Silero VAD indisponível ({e:#}); usando detector por energia");
            Box::new(Energia::default())
        }
    }
}

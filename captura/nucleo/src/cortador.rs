//! Corta o áudio de um canal em trechos de 15–60 s delimitados pela VAD.
//! As pausas internas ficam no trecho (a hora de cada palavra que o ASR devolve continua certa);
//! silêncio longo fecha o trecho; o silêncio de fora nunca sai do PC.

use chrono::{DateTime, Duration, Utc};
use std::collections::VecDeque;

use crate::vad::{JANELA, TAXA};

const PRE_ROLL_JANELAS: usize = 10; // ~320 ms antes da fala
const MIN_TRECHO_S: f32 = 15.0;
const MAX_TRECHO_S: f32 = 60.0;
const PAUSA_CORTE_S: f32 = 1.0; // pausa que fecha um trecho que já tem 15 s
const SILENCIO_FECHA_S: f32 = 3.0; // silêncio que fecha qualquer trecho
const MIN_FALA_S: f32 = 0.4; // menos fala que isso não vale um trecho
const CAUDA_S: f32 = 0.3; // silêncio mantido no fim

pub struct Trecho {
    pub amostras: Vec<f32>,
    pub inicio: DateTime<Utc>,
    pub fim: DateTime<Utc>,
    /// fração do trecho com fala
    pub razao_fala: f32,
    /// probabilidade de fala de cada janela de 512 amostras (para a regra do interlocutor ignorar silêncios)
    pub probs: Vec<f32>,
}

pub struct Cortador {
    limiar_entra: f32,
    limiar_sai: f32,
    em_fala: bool,
    pre_roll: VecDeque<(Vec<f32>, f32)>,
    buffer: Vec<f32>,
    probs: Vec<f32>,
    inicio: Option<DateTime<Utc>>,
    amostras_fala: usize,
    amostras_silencio: usize,
}

fn segundos(n: usize) -> f32 {
    n as f32 / TAXA as f32
}

impl Cortador {
    pub fn novo(limiar: f32) -> Cortador {
        Cortador {
            limiar_entra: limiar,
            limiar_sai: (limiar - 0.15).max(0.05),
            em_fala: false,
            pre_roll: VecDeque::with_capacity(PRE_ROLL_JANELAS),
            buffer: Vec::new(),
            probs: Vec::new(),
            inicio: None,
            amostras_fala: 0,
            amostras_silencio: 0,
        }
    }

    pub fn ativo(&self) -> bool {
        self.inicio.is_some()
    }

    /// Uma janela de 512 amostras, a hora do seu início e a probabilidade de fala.
    pub fn janela(&mut self, amostras: &[f32], ts: DateTime<Utc>, prob: f32) -> Option<Trecho> {
        debug_assert_eq!(amostras.len(), JANELA);
        let fala = if self.em_fala { prob >= self.limiar_sai } else { prob >= self.limiar_entra };
        self.em_fala = fala;

        if self.inicio.is_none() {
            if !fala {
                if self.pre_roll.len() == PRE_ROLL_JANELAS {
                    self.pre_roll.pop_front();
                }
                self.pre_roll.push_back((amostras.to_vec(), prob));
                return None;
            }
            let anteriores: usize = self.pre_roll.iter().map(|(j, _)| j.len()).sum();
            self.inicio = Some(ts - Duration::microseconds((segundos(anteriores) * 1e6) as i64));
            for (j, p) in self.pre_roll.drain(..) {
                self.buffer.extend_from_slice(&j);
                self.probs.push(p);
            }
            self.amostras_silencio = 0;
        }

        self.buffer.extend_from_slice(amostras);
        self.probs.push(prob);
        if fala {
            self.amostras_fala += amostras.len();
            self.amostras_silencio = 0;
        } else {
            self.amostras_silencio += amostras.len();
        }

        let dur = segundos(self.buffer.len());
        let silencio = segundos(self.amostras_silencio);
        if (silencio >= PAUSA_CORTE_S && dur >= MIN_TRECHO_S) || silencio >= SILENCIO_FECHA_S || dur >= MAX_TRECHO_S {
            return self.fechar();
        }
        None
    }

    /// Lacuna na linha do tempo (o loopback não entrega pacotes no silêncio, a sessão foi pausada…).
    pub fn lacuna(&mut self) -> Option<Trecho> {
        self.pre_roll.clear();
        self.em_fala = false;
        self.fechar()
    }

    pub fn fechar(&mut self) -> Option<Trecho> {
        let inicio = self.inicio.take()?;
        let mut amostras = std::mem::take(&mut self.buffer);
        let mut probs = std::mem::take(&mut self.probs);
        let fala = self.amostras_fala;
        let silencio_final = self.amostras_silencio;
        self.amostras_fala = 0;
        self.amostras_silencio = 0;
        // corta o silêncio do fim, deixando uma cauda curta
        let cauda = (CAUDA_S * TAXA as f32) as usize;
        if silencio_final > cauda {
            let novo = amostras.len().saturating_sub(silencio_final - cauda);
            amostras.truncate(novo);
        }
        probs.truncate(amostras.len().div_ceil(JANELA));
        if segundos(fala) < MIN_FALA_S || amostras.is_empty() {
            return None;
        }
        let fim = inicio + Duration::microseconds((segundos(amostras.len()) * 1e6) as i64);
        let razao_fala = (fala as f32 / amostras.len() as f32).min(1.0);
        Some(Trecho { amostras, inicio, fim, razao_fala, probs })
    }
}

/// WAV 16 kHz mono 16 bits (o que o ASR recebe; Opus fica para a v1.1)
pub fn para_wav(amostras: &[f32]) -> anyhow::Result<Vec<u8>> {
    let spec = hound::WavSpec { channels: 1, sample_rate: TAXA as u32, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut cursor = std::io::Cursor::new(Vec::with_capacity(amostras.len() * 2 + 44));
    {
        let mut w = hound::WavWriter::new(&mut cursor, spec)?;
        for &a in amostras {
            w.write_sample((a.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)?;
        }
        w.finalize()?;
    }
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod testes {
    use super::*;

    fn alimentar(c: &mut Cortador, t0: DateTime<Utc>, padrao: &[(f32, f32)]) -> Vec<Trecho> {
        // padrao: (segundos, prob)
        let mut saida = vec![];
        let mut n = 0usize;
        let janela = vec![0.1f32; JANELA];
        for &(seg, prob) in padrao {
            let janelas = (seg * TAXA as f32 / JANELA as f32) as usize;
            for _ in 0..janelas {
                let ts = t0 + Duration::microseconds((segundos(n) * 1e6) as i64);
                if let Some(t) = c.janela(&janela, ts, prob) {
                    saida.push(t);
                }
                n += JANELA;
            }
        }
        saida
    }

    #[test]
    fn silencio_nao_gera_trecho() {
        let mut c = Cortador::novo(0.5);
        assert!(alimentar(&mut c, Utc::now(), &[(30.0, 0.0)]).is_empty());
        assert!(!c.ativo());
    }

    #[test]
    fn fala_curta_seguida_de_silencio_fecha_em_3s() {
        let mut c = Cortador::novo(0.5);
        let t0 = Utc::now();
        let r = alimentar(&mut c, t0, &[(2.0, 0.0), (5.0, 0.9), (4.0, 0.0)]);
        assert_eq!(r.len(), 1);
        let t = &r[0];
        let dur = (t.fim - t.inicio).num_milliseconds() as f32 / 1000.0;
        assert!((5.0..6.0).contains(&dur), "duração {dur}");
        // começa ~320 ms antes da fala (pre-roll)
        let atraso = (t.inicio - t0).num_milliseconds();
        assert!((1600..1800).contains(&atraso), "início {atraso} ms");
    }

    #[test]
    fn fala_continua_corta_em_60s() {
        let mut c = Cortador::novo(0.5);
        let r = alimentar(&mut c, Utc::now(), &[(130.0, 0.9)]);
        assert_eq!(r.len(), 2);
        for t in &r {
            let dur = (t.fim - t.inicio).num_milliseconds() as f32 / 1000.0;
            assert!((59.0..=60.1).contains(&dur), "duração {dur}");
        }
    }

    #[test]
    fn pausa_de_1s_corta_depois_de_15s() {
        let mut c = Cortador::novo(0.5);
        let r = alimentar(&mut c, Utc::now(), &[(16.0, 0.9), (1.2, 0.0), (5.0, 0.9)]);
        assert_eq!(r.len(), 1);
        assert!(c.ativo(), "a fala depois da pausa abre outro trecho");
    }

    #[test]
    fn wav_tem_cabecalho() {
        let w = para_wav(&[0.0; 1600]).unwrap();
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(w.len(), 44 + 3200);
    }
}

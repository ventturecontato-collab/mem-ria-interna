//! Vozes frequentes não identificadas.
//!
//! Cada turno "outra pessoa" que sobe para a transcrição (≥ 3 s) vira um vetor de voz e entra num grupo: vozes
//! parecidas (cosseno ≥ 0,55 com o centro do grupo) caem no mesmo grupo. Quando um grupo junta bastante fala
//! (≥ 2 min em ≥ 5 falas), o painel sugere: "esta voz aparece muito; quer dar um nome?".
//!
//! Para o dono reconhecer a voz, cada grupo guarda até 3 trechos curtos (≤ 8 s) em
//! %LOCALAPPDATA%\MemoriaAmbiente\vozes_desconhecidas. É a única exceção à regra "o áudio não é guardado", e por
//! isso os trechos somem ao nomear, ao descartar, ou depois de 7 dias sem a voz aparecer.
//! Ao nomear, o centro do grupo vira uma pessoa cadastrada (vozes_pessoas.json), como se ela tivesse gravado.

use anyhow::{Context, Result};
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::config::pasta_dados;
use crate::vad::TAXA;
use crate::voz::{self, Voz, cosseno};

/// pedaço mais curto que isso não entra (vetor pouco confiável)
const MIN_PEDACO_S: f32 = 3.0;
/// o turno "outra pessoa" é cortado em pedaços deste tamanho: duas pessoas sem cadastro conversando caem no mesmo
/// turno, e cada pedaço tende a ter uma voz só (vetor limpo e trecho para ouvir com uma pessoa só)
const PEDACO_S: f32 = 6.0;
/// cosseno com o centro do grupo a partir do qual é a mesma voz (pessoas diferentes ficam bem abaixo; o limiar
/// calibrado de uma pessoa cadastrada fica entre 0,30 e 0,60 para janelas de 1,5 s, e pedaços de 6 s são mais estáveis)
const MESMO_GRUPO: f32 = 0.5;
/// dois grupos tão parecidos assim são a mesma voz e se juntam
const JUNTAR: f32 = 0.6;
const AMOSTRAS: usize = 3;
/// quando sugerir: fala acumulada e número de falas
pub const SUGERIR_S: f32 = 120.0;
pub const SUGERIR_FALAS: u32 = 5;
const VALIDADE_DIAS: i64 = 7;
const MAX_GRUPOS: usize = 40;

static TRAVA: Mutex<()> = Mutex::new(());
/// quantas vozes esperam nome, e a data do grupos.json de quando foi contado
static SUGERIDAS: Mutex<Option<(std::time::SystemTime, usize)>> = Mutex::new(None);

pub fn pasta() -> PathBuf {
    pasta_dados().join("vozes_desconhecidas")
}

fn caminho_grupos() -> PathBuf {
    pasta().join("grupos.json")
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Amostra {
    pub arquivo: String,
    pub segundos: f32,
    /// com o centro do grupo (recalculada quando o centro anda)
    pub semelhanca: f32,
    #[serde(default)]
    pub vetor: Vec<f32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Grupo {
    pub id: u32,
    pub vetor: Vec<f32>,
    pub segundos: f32,
    pub falas: u32,
    pub primeiro: DateTime<Utc>,
    pub ultimo: DateTime<Utc>,
    /// "não reconheço": continua no grupo (para não ser sugerido de novo), sem trechos guardados
    #[serde(default)]
    pub ignorado: bool,
    #[serde(default)]
    pub amostras: Vec<Amostra>,
}

impl Grupo {
    pub fn sugerido(&self) -> bool {
        !self.ignorado && self.segundos >= SUGERIR_S && self.falas >= SUGERIR_FALAS && !self.amostras.is_empty()
    }
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Desconhecidas {
    pub grupos: Vec<Grupo>,
    #[serde(default)]
    pub proximo_id: u32,
}

fn normalizar(v: &mut [f32]) {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        v.iter_mut().for_each(|x| *x /= n);
    }
}

/// Resultado de pôr um vetor num grupo.
#[derive(Debug, PartialEq)]
pub struct Encaixe {
    pub id: u32,
    pub semelhanca: f32,
    pub novo: bool,
}

impl Desconhecidas {
    /// Parte pura: põe o vetor no grupo mais parecido (ou cria um) e atualiza o centro, ponderado pelos segundos.
    pub fn agrupar(&mut self, vetor: &[f32], segundos: f32, agora: DateTime<Utc>) -> Encaixe {
        let melhor = self
            .grupos
            .iter()
            .enumerate()
            .map(|(i, g)| (i, cosseno(vetor, &g.vetor)))
            .max_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((i, s)) = melhor.filter(|(_, s)| *s >= MESMO_GRUPO) {
            let g = &mut self.grupos[i];
            let (a, b) = (g.segundos, segundos);
            g.vetor.iter_mut().zip(vetor).for_each(|(c, x)| *c = *c * a + x * b);
            normalizar(&mut g.vetor);
            g.segundos += segundos;
            g.falas += 1;
            g.ultimo = agora;
            return Encaixe { id: g.id, semelhanca: s, novo: false };
        }
        // grupo novo; no limite, sai o menor dos não sugeridos
        if self.grupos.len() >= MAX_GRUPOS {
            if let Some(i) = self.grupos.iter().enumerate().filter(|(_, g)| !g.sugerido()).min_by(|a, b| a.1.segundos.total_cmp(&b.1.segundos)).map(|(i, _)| i) {
                self.grupos.remove(i);
            }
        }
        self.proximo_id += 1;
        let mut v = vetor.to_vec();
        normalizar(&mut v);
        self.grupos.push(Grupo { id: self.proximo_id, vetor: v, segundos, falas: 1, primeiro: agora, ultimo: agora, ignorado: false, amostras: vec![] });
        Encaixe { id: self.proximo_id, semelhanca: 1.0, novo: true }
    }

    /// Junta grupos que viraram a mesma voz (o centro de cada um anda com o tempo). Devolve os trechos que sobraram.
    pub fn juntar_parecidos(&mut self) -> Vec<Amostra> {
        let mut sobras = vec![];
        let mut i = 0;
        while i < self.grupos.len() {
            let mut j = i + 1;
            while j < self.grupos.len() {
                if cosseno(&self.grupos[i].vetor, &self.grupos[j].vetor) >= JUNTAR {
                    let b = self.grupos.remove(j);
                    let a = &mut self.grupos[i];
                    let (pa, pb) = (a.segundos, b.segundos);
                    a.vetor.iter_mut().zip(&b.vetor).for_each(|(c, x)| *c = *c * pa + x * pb);
                    normalizar(&mut a.vetor);
                    a.segundos += b.segundos;
                    a.falas += b.falas;
                    a.primeiro = a.primeiro.min(b.primeiro);
                    a.ultimo = a.ultimo.max(b.ultimo);
                    a.ignorado |= b.ignorado;
                    a.amostras.extend(b.amostras);
                    for x in a.amostras.iter_mut().filter(|x| !x.vetor.is_empty()) {
                        x.semelhanca = cosseno(&x.vetor, &a.vetor);
                    }
                    a.amostras.sort_by(|x, y| y.semelhanca.total_cmp(&x.semelhanca));
                    let limite = if a.ignorado { 0 } else { AMOSTRAS };
                    while a.amostras.len() > limite {
                        sobras.push(a.amostras.pop().unwrap());
                    }
                } else {
                    j += 1;
                }
            }
            i += 1;
        }
        sobras
    }

    /// Tira grupos sem a voz há mais de 7 dias. Devolve os trechos a apagar.
    pub fn expirar(&mut self, agora: DateTime<Utc>) -> Vec<Amostra> {
        let mut sobras = vec![];
        self.grupos.retain_mut(|g| {
            let vivo = (agora - g.ultimo).num_days() < VALIDADE_DIAS;
            if !vivo {
                sobras.append(&mut g.amostras);
            }
            vivo
        });
        sobras
    }
}

// ---------------------------------------------------------------------------------------------
// Disco (sempre sob a trava: a thread de voz e os comandos do painel mexem no mesmo arquivo)
// ---------------------------------------------------------------------------------------------

fn carregar() -> Desconhecidas {
    std::fs::read_to_string(caminho_grupos()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn salvar(d: &Desconhecidas) -> Result<()> {
    std::fs::create_dir_all(pasta())?;
    let tmp = caminho_grupos().with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string(d)?)?;
    std::fs::rename(tmp, caminho_grupos())?;
    Ok(())
}

fn apagar_arquivos(amostras: &[Amostra]) {
    for a in amostras {
        let _ = std::fs::remove_file(pasta().join(&a.arquivo));
    }
}

/// Corta um turno em pedaços de ~6 s; a sobra curta do fim vai junto com o último pedaço.
pub fn pedacos(amostras: &[f32]) -> Vec<&[f32]> {
    let tam = (PEDACO_S * TAXA as f32) as usize;
    let min = (MIN_PEDACO_S * TAXA as f32) as usize;
    let mut v: Vec<&[f32]> = vec![];
    let mut ini = 0;
    while ini < amostras.len() {
        let resto = amostras.len() - ini;
        let fim = if resto < tam + min { amostras.len() } else { ini + tam };
        if fim - ini >= min {
            v.push(&amostras[ini..fim]);
        }
        ini = fim;
    }
    v
}

/// Chamado pela thread de voz para cada turno "outra pessoa" que subiu para a transcrição.
pub fn observar(voz: &mut Voz, amostras: &[f32], agora: DateTime<Utc>) -> Result<()> {
    let ps = pedacos(amostras);
    if ps.is_empty() {
        return Ok(());
    }
    let vetores = ps.iter().map(|p| voz.vetor(p)).collect::<Result<Vec<_>>>()?;
    let _t = TRAVA.lock().unwrap();
    let mut d = carregar();
    let mut sobras = d.expirar(agora);
    let mut algum_novo = false;
    let mut tocados: Vec<u32> = vec![];
    for (trecho, vetor) in ps.iter().zip(&vetores) {
        let segundos = trecho.len() as f32 / TAXA as f32;
        let e = d.agrupar(vetor, segundos, agora);
        algum_novo |= e.novo;
        // trecho para ouvir: até 3 por grupo; cheio, troca o menos parecido com a voz se este for melhor
        let g = d.grupos.iter_mut().find(|g| g.id == e.id).context("grupo sumiu")?;
        // uma fala por turno, não por pedaço
        if tocados.contains(&g.id) {
            g.falas -= 1;
        } else {
            tocados.push(g.id);
        }
        if g.ignorado {
            continue;
        }
        // o centro anda: a semelhança de cada trecho é recalculada contra o centro de agora
        for a in g.amostras.iter_mut().filter(|a| !a.vetor.is_empty()) {
            a.semelhanca = cosseno(&a.vetor, &g.vetor);
        }
        let s = cosseno(vetor, &g.vetor);
        let pior = g.amostras.iter().enumerate().min_by(|a, b| a.1.semelhanca.total_cmp(&b.1.semelhanca)).map(|(i, a)| (i, a.semelhanca));
        if g.amostras.len() < AMOSTRAS || pior.is_some_and(|(_, p)| s > p) {
            let arquivo = format!("{}-{}.wav", g.id, uuid::Uuid::now_v7());
            std::fs::create_dir_all(pasta())?;
            std::fs::write(pasta().join(&arquivo), crate::cortador::para_wav(trecho)?)?;
            if g.amostras.len() >= AMOSTRAS {
                let (i, _) = pior.unwrap();
                sobras.push(g.amostras.remove(i));
            }
            g.amostras.push(Amostra { arquivo, segundos, semelhanca: s, vetor: vetor.clone() });
        }
    }
    if algum_novo {
        sobras.extend(d.juntar_parecidos());
    }
    salvar(&d)?;
    drop(_t);
    apagar_arquivos(&sobras);
    Ok(())
}

/// O que o painel mostra de cada voz sugerida.
#[derive(Serialize, Debug)]
pub struct Sugestao {
    pub id: u32,
    pub segundos: f32,
    pub falas: u32,
    pub primeiro: String,
    pub ultimo: String,
    pub amostras: usize,
}

pub fn sugestoes() -> Vec<Sugestao> {
    let _t = TRAVA.lock().unwrap();
    let mut d = carregar();
    let sobras = d.expirar(Utc::now());
    if !sobras.is_empty() {
        let _ = salvar(&d);
        apagar_arquivos(&sobras);
    }
    let hora = |t: DateTime<Utc>| t.with_timezone(&Local).format("%d/%m %H:%M").to_string();
    let mut v: Vec<Sugestao> = d
        .grupos
        .iter()
        .filter(|g| g.sugerido())
        .map(|g| Sugestao { id: g.id, segundos: g.segundos, falas: g.falas, primeiro: hora(g.primeiro), ultimo: hora(g.ultimo), amostras: g.amostras.len() })
        .collect();
    v.sort_by(|a, b| b.segundos.total_cmp(&a.segundos));
    v
}

/// Todos os grupos (diagnóstico).
pub fn grupos() -> Vec<Grupo> {
    let _t = TRAVA.lock().unwrap();
    carregar().grupos
}

/// Quantas vozes estão esperando um nome (para o aviso do painel; sem limpar nada).
pub fn quantas_sugeridas() -> usize {
    // o painel pergunta a cada 3 s: só relê o arquivo quando ele mudou
    let Ok(data) = std::fs::metadata(caminho_grupos()).and_then(|m| m.modified()) else {
        return 0;
    };
    let mut c = SUGERIDAS.lock().unwrap();
    if let Some((d, n)) = *c {
        if d == data {
            return n;
        }
    }
    let n = {
        let _t = TRAVA.lock().unwrap();
        carregar().grupos.iter().filter(|g| g.sugerido()).count()
    };
    *c = Some((data, n));
    n
}

/// O WAV de um trecho (para tocar no painel).
pub fn amostra_wav(id: u32, indice: usize) -> Result<Vec<u8>> {
    let _t = TRAVA.lock().unwrap();
    let d = carregar();
    let g = d.grupos.iter().find(|g| g.id == id).context("essa voz não está mais na lista")?;
    let a = g.amostras.get(indice).context("trecho não encontrado")?;
    Ok(std::fs::read(pasta().join(&a.arquivo))?)
}

fn ler_wav(bytes: &[u8]) -> Result<Vec<f32>> {
    let mut r = hound::WavReader::new(std::io::Cursor::new(bytes))?;
    Ok(r.samples::<i16>().filter_map(|s| s.ok()).map(|s| s as f32 / i16::MAX as f32).collect())
}

/// Dá nome a uma voz: o centro do grupo vira uma pessoa cadastrada; o grupo e os trechos são apagados.
/// O limiar é calibrado como no cadastro: janelas de 1,5 s dos trechos guardados contra o centro.
pub fn nomear(id: u32, nome: &str) -> Result<voz::Pessoa> {
    let nome = voz::validar_nome(nome)?;
    let _t = TRAVA.lock().unwrap();
    let mut d = carregar();
    let i = d.grupos.iter().position(|g| g.id == id).context("essa voz não está mais na lista")?;
    let g = d.grupos[i].clone();
    if let Some(dono) = voz::carregar_perfil() {
        let s = cosseno(&g.vetor, &dono.vetor);
        anyhow::ensure!(s < 0.7, "essa voz parece a sua (semelhança {s:.2}); não dá para cadastrá-la com outro nome");
    }
    let mut modelo = Voz::carregar(&voz::caminho_modelo())?;
    let tam = (voz::JANELA_S * TAXA as f32) as usize;
    let passo = (voz::PASSO_S * TAXA as f32) as usize;
    let mut sims = vec![];
    for a in &g.amostras {
        let x = ler_wav(&std::fs::read(pasta().join(&a.arquivo))?)?;
        for lote in voz::janelas(&x, tam, passo).chunks(32) {
            for v in modelo.vetores(lote)? {
                sims.push(cosseno(&v, &g.vetor));
            }
        }
    }
    sims.sort_by(f32::total_cmp);
    let p10 = sims.get(sims.len() / 10).copied().unwrap_or(0.55);
    // como no cadastro: média da semelhança de pedaços de alguns segundos com o centro
    let cs: Vec<f32> = g.amostras.iter().filter(|a| !a.vetor.is_empty()).map(|a| cosseno(&a.vetor, &g.vetor)).collect();
    let consistencia = if cs.is_empty() { 0.0 } else { cs.iter().sum::<f32>() / cs.len() as f32 };
    let pessoa = voz::Pessoa {
        nome,
        perfil: voz::Perfil {
            vetor: g.vetor.clone(),
            consistencia,
            segundos_de_fala: g.segundos,
            limiar: (p10 - 0.1).clamp(0.30, 0.60),
            criado_em: Local::now().to_rfc3339(),
            modelo: "wespeaker-voxceleb-resnet34-LM (voz ouvida no ambiente)".into(),
        },
    };
    voz::adicionar_pessoa(pessoa.clone())?;
    let removido = d.grupos.remove(i);
    salvar(&d)?;
    drop(_t);
    apagar_arquivos(&removido.amostras);
    log::info!("voz frequente nomeada: {:.0} s de fala, limiar {:.2}", pessoa.perfil.segundos_de_fala, pessoa.perfil.limiar);
    Ok(pessoa)
}

/// "Não reconheço": apaga os trechos e deixa de sugerir essa voz (o grupo continua, sem áudio, para ela não voltar).
pub fn descartar(id: u32) -> Result<()> {
    let _t = TRAVA.lock().unwrap();
    let mut d = carregar();
    let g = d.grupos.iter_mut().find(|g| g.id == id).context("essa voz não está mais na lista")?;
    g.ignorado = true;
    let sobras = std::mem::take(&mut g.amostras);
    salvar(&d)?;
    drop(_t);
    apagar_arquivos(&sobras);
    Ok(())
}

#[cfg(test)]
mod testes {
    use super::*;

    fn vetor(base: usize, ruido: f32) -> Vec<f32> {
        let mut v = vec![0.0; 16];
        v[base] = 1.0;
        v[(base + 1) % 16] = ruido;
        v
    }

    #[test]
    fn mesma_voz_cai_no_mesmo_grupo_e_vira_sugestao() {
        let mut d = Desconhecidas::default();
        let t0 = Utc::now();
        let a = d.agrupar(&vetor(0, 0.1), 30.0, t0);
        assert!(a.novo);
        for k in 1..5 {
            let e = d.agrupar(&vetor(0, 0.1 + k as f32 * 0.05), 25.0, t0);
            assert_eq!(e.id, a.id);
            assert!(!e.novo);
        }
        let outra = d.agrupar(&vetor(5, 0.0), 10.0, t0);
        assert!(outra.novo);
        assert_eq!(d.grupos.len(), 2);
        let g = &mut d.grupos[0];
        assert_eq!(g.falas, 5);
        assert!((g.segundos - 130.0).abs() < 1e-3);
        assert!(!g.sugerido(), "sem trecho para ouvir não é sugerido");
        g.amostras.push(Amostra { arquivo: "x.wav".into(), segundos: 8.0, semelhanca: 0.9, vetor: vec![] });
        assert!(g.sugerido());
        g.ignorado = true;
        assert!(!g.sugerido());
    }

    #[test]
    fn grupos_parecidos_se_juntam_e_antigos_expiram() {
        let mut d = Desconhecidas::default();
        let t0 = Utc::now();
        d.agrupar(&vetor(0, 0.0), 10.0, t0);
        d.agrupar(&vetor(3, 0.0), 10.0, t0);
        // o segundo grupo "anda" até ficar igual ao primeiro
        d.grupos[1].vetor = vetor(0, 0.05);
        d.grupos[1].amostras = (0..3).map(|k| Amostra { arquivo: format!("{k}"), segundos: 5.0, semelhanca: k as f32 / 10.0, vetor: vec![] }).collect();
        d.grupos[0].amostras = vec![Amostra { arquivo: "a".into(), segundos: 5.0, semelhanca: 0.9, vetor: vec![] }];
        let sobras = d.juntar_parecidos();
        assert_eq!(d.grupos.len(), 1);
        assert_eq!(d.grupos[0].amostras.len(), AMOSTRAS);
        assert_eq!(sobras.len(), 1);
        assert_eq!(sobras[0].semelhanca, 0.0, "sai o trecho menos parecido");
        // 8 dias depois, some
        let sobras = d.expirar(t0 + chrono::Duration::days(8));
        assert!(d.grupos.is_empty());
        assert_eq!(sobras.len(), AMOSTRAS);
    }
}

#[cfg(test)]
mod testes_pedacos {
    use super::*;

    #[test]
    fn turno_vira_pedacos_de_6s() {
        let s = |x: f32| vec![0f32; (x * TAXA as f32) as usize];
        let tam = |v: Vec<&[f32]>| v.iter().map(|p| p.len() as f32 / TAXA as f32).collect::<Vec<_>>();
        assert!(pedacos(&s(2.0)).is_empty(), "curto demais");
        assert_eq!(tam(pedacos(&s(4.0))), [4.0]);
        assert_eq!(tam(pedacos(&s(8.0))), [8.0], "sobra de 2 s vai junto");
        assert_eq!(tam(pedacos(&s(10.0))), [6.0, 4.0]);
        assert_eq!(tam(pedacos(&s(20.0))), [6.0, 6.0, 8.0]);
    }
}

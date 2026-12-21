//! captura-cli: roda a captura no terminal (para testar sem a bandeja).
//!
//!   captura-cli                 liga mic, áudio do sistema e tela; Enter para parar
//!   captura-cli --info-vad      carrega o Silero e mostra entradas/saídas e uma medição
//!   captura-cli --info-voz      entradas/saídas do modelo de voz e se há voz cadastrada
//!   captura-cli --voz-comparar ref.wav a.wav …  perfil temporário de ref.wav, semelhança e turnos dos outros
//!   captura-cli --microfones   lista os microfones conectados (e qual está escolhido)
//!   captura-cli --sessoes      quem segura o mic e quem está tocando agora
//!   captura-cli --tela [seg]    espera N s (padrão 3), lê a janela em foco (UIA/OCR) e mostra — não envia
//!   captura-cli --tela 3 --ocr  idem, mas força o OCR do Windows (testa o caminho sem UIA)
//!   captura-cli --fila         o que está esperando envio
//!   --env <arquivo>             lê MEMORIA_TOKEN de um .env (ex.: ..\cerebro\.env)
//!   --sem <mic|sistema|tela>    desliga uma fonte nesta execução (pode repetir)
//!   --por <seg>                 roda N segundos e para (sem esperar Enter)

use std::io::BufRead;
use std::path::PathBuf;

use nucleo::config::{Config, ModoMic, caminho_modelo_vad, pasta_dados};
use nucleo::{Captura, fila::Fila, sessoes, tela, vad, win};

fn main() -> anyhow::Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info,ort=warn")).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let tem = |f: &str| args.iter().any(|a| a == f);
    let valor = |f: &str| args.iter().position(|a| a == f).and_then(|i| args.get(i + 1)).cloned();

    let mut cfg = Config::carregar();
    if cfg.token.is_empty() {
        let env = valor("--env").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("../cerebro/.env"));
        if let Some(t) = Config::token_de_env(&env) {
            cfg.token = t;
        }
    }
    for (i, a) in args.iter().enumerate() {
        if a == "--sem" {
            match args.get(i + 1).map(String::as_str) {
                Some("mic") => cfg.mic_ativo = false,
                Some("sistema") => cfg.sistema_ativo = false,
                Some("tela") => cfg.tela_ativa = false,
                outro => anyhow::bail!("--sem espera mic, sistema ou tela (veio {outro:?})"),
            }
        }
    }
    if tem("--mic-sempre") {
        cfg.modo_mic = ModoMic::Sempre;
    }

    if tem("--info-vad") {
        let caminho = caminho_modelo_vad();
        let s = vad::Silero::carregar(&caminho)?;
        println!("modelo: {}\n{}", caminho.display(), s.descrever());
        let mut v: Box<dyn vad::Vad> = Box::new(s);
        let silencio = vec![0.0f32; vad::JANELA];
        let tom: Vec<f32> = (0..vad::JANELA).map(|i| (i as f32 * 0.07).sin() * 0.3).collect();
        let p0 = (0..10).map(|_| v.prob(&silencio)).last().unwrap();
        v.reiniciar();
        let p1 = (0..10).map(|_| v.prob(&tom)).last().unwrap();
        println!("prob(silêncio) = {p0:.3} · prob(tom puro) = {p1:.3}  (nenhum dos dois é fala: ambos devem ficar baixos)");
        return Ok(());
    }
    if tem("--info-voz") {
        let v = nucleo::voz::Voz::carregar(&nucleo::voz::caminho_modelo())?;
        println!("modelo: {}\n{}", nucleo::voz::caminho_modelo().display(), v.descrever());
        match nucleo::voz::carregar_perfil() {
            Some(p) => println!("voz cadastrada em {} · {:.0} s de fala · consistência {:.2}", p.criado_em, p.segundos_de_fala, p.consistencia),
            None => println!("nenhuma voz cadastrada"),
        }
        return Ok(());
    }
    if let Some(i) = args.iter().position(|a| a == "--voz-comparar") {
        // captura-cli --voz-comparar referencia.wav outro1.wav outro2.wav …  (nada é salvo)
        let ler = |c: &str| -> anyhow::Result<Vec<f32>> {
            let mut r = hound::WavReader::open(c)?;
            let s = r.spec();
            anyhow::ensure!(s.sample_rate == 16000 && s.channels == 1, "{c}: precisa ser WAV 16 kHz mono");
            Ok(r.samples::<i16>().map(|x| x.map(|v| v as f32 / 32768.0)).collect::<Result<_, _>>()?)
        };
        let arquivos = &args[i + 1..];
        anyhow::ensure!(arquivos.len() >= 2, "uso: --voz-comparar eu.wav [Nome=pessoa.wav…] outro.wav [mais.wav…]");
        let mut v = nucleo::voz::Voz::carregar(&nucleo::voz::caminho_modelo())?;
        let perfil = nucleo::voz::criar_perfil(&mut v, &ler(&arquivos[0])?)?;
        println!("perfil de {}: {:.0} s de fala, consistência {:.2}, limiar calibrado {:.2}", arquivos[0], perfil.segundos_de_fala, perfil.consistencia, perfil.limiar);
        // referências temporárias (nada é salvo): "Eu" = o primeiro arquivo; Nome=arquivo.wav = pessoas
        let mut refs = vec![nucleo::voz::Referencia { rotulo: "Eu".into(), limiar: cfg.limiar_voz.unwrap_or(perfil.limiar), vetor: perfil.vetor.clone() }];
        let mut testes = vec![];
        for a in &arquivos[1..] {
            match a.split_once('=') {
                Some((nome, arq)) if arq.ends_with(".wav") => {
                    let p = nucleo::voz::criar_perfil(&mut v, &ler(arq)?)?;
                    let s = nucleo::voz::cosseno(&p.vetor, &perfil.vetor);
                    println!("pessoa {nome}: consistência {:.2}, limiar {:.2}, semelhança com Eu {s:.2}", p.consistencia, p.limiar);
                    refs.push(nucleo::voz::Referencia { rotulo: nome.to_string(), limiar: p.limiar, vetor: p.vetor });
                }
                _ => testes.push(a),
            }
        }
        let mut vad = vad::criar(&caminho_modelo_vad());
        for a in testes {
            let x = ler(a)?;
            let probs: Vec<f32> = x.chunks_exact(vad::JANELA).map(|j| vad.prob(j)).collect();
            let fala = nucleo::voz::so_fala(&x);
            let sim = nucleo::voz::cosseno(&v.vetor(&fala)?, &perfil.vetor);
            let t0 = std::time::Instant::now();
            let ts = nucleo::voz::turnos(&mut v, &refs, &x, &probs)?;
            let desc: Vec<String> = ts
                .iter()
                .map(|t| format!("{:.1}–{:.1}s {} ({:.2})", t.inicio as f32 / 16000.0, t.fim as f32 / 16000.0, t.rotulo(&refs), t.semelhanca))
                .collect();
            println!("{a}: semelhança {sim:.2} · turnos em {} ms: {}", t0.elapsed().as_millis(), desc.join(" | "));
        }
        return Ok(());
    }
    if let Some(i) = args.iter().position(|a| a == "--voz-janelas") {
        // captura-cli --voz-janelas a.wav …  janelas de 1,5 s (como na captura) contra as vozes cadastradas; nada é salvo
        let refs = nucleo::voz::referencias(cfg.limiar_voz);
        anyhow::ensure!(!refs.is_empty(), "nenhuma voz cadastrada");
        let mut v = nucleo::voz::Voz::carregar(&nucleo::voz::caminho_modelo())?;
        let (tam, passo) = ((nucleo::voz::JANELA_S * 16000.0) as usize, (nucleo::voz::PASSO_S * 16000.0) as usize);
        let limiares: Vec<f32> = refs.iter().map(|r| r.limiar).collect();
        for a in &args[i + 1..] {
            let mut r = hound::WavReader::open(a)?;
            let x: Vec<f32> = r.samples::<i16>().map(|s| s.map(|v| v as f32 / 32768.0)).collect::<Result<_, _>>()?;
            let js: Vec<&[f32]> = (0..x.len().saturating_sub(tam) / passo + 1).filter(|k| k * passo + tam <= x.len()).map(|k| &x[k * passo..k * passo + tam]).collect();
            let mut soma = vec![0f32; refs.len()];
            let mut ganhou = vec![0usize; refs.len() + 1];
            for lote in js.chunks(32) {
                for e in v.vetores(lote)? {
                    let sims: Vec<f32> = refs.iter().map(|r| nucleo::voz::cosseno(&e, &r.vetor)).collect();
                    sims.iter().enumerate().for_each(|(k, s)| soma[k] += s);
                    ganhou[nucleo::voz::escolher(&sims, &limiares).0.unwrap_or(refs.len())] += 1;
                }
            }
            let n = js.len().max(1) as f32;
            let medias: Vec<String> = refs.iter().zip(&soma).map(|(r, s)| format!("{} {:.2} (limiar {:.2})", r.rotulo, s / n, r.limiar)).collect();
            let votos: Vec<String> = refs.iter().map(|r| r.rotulo.as_str()).chain(["outra pessoa"]).zip(&ganhou).filter(|(_, c)| **c > 0).map(|(r, c)| format!("{r} {c}")).collect();
            println!("{a}: {} janelas · média: {} · reconhecida como: {}", js.len(), medias.join(" · "), votos.join(", "));
        }
        return Ok(());
    }
    if let Some(i) = args.iter().position(|a| a == "--vozes-frequentes") {
        // captura-cli --vozes-frequentes [a.wav …]          lista as vozes sem nome que mais aparecem
        //   com arquivos: cada um entra como um turno "outra pessoa" (grava em %LOCALAPPDATA%\MemoriaAmbiente)
        // captura-cli --vozes-frequentes --nomear ID Nome   dá nome a uma delas
        use nucleo::desconhecidas as d;
        let resto = &args[i + 1..];
        if resto.first().map(String::as_str) == Some("--nomear") {
            let (Some(id), Some(nome)) = (resto.get(1).and_then(|x| x.parse().ok()), resto.get(2)) else {
                anyhow::bail!("uso: --vozes-frequentes --nomear ID Nome");
            };
            let p = d::nomear(id, nome)?;
            println!("{}: limiar {:.2}, consistência {:.2}, {:.0} s de fala", p.nome, p.perfil.limiar, p.perfil.consistencia, p.perfil.segundos_de_fala);
            return Ok(());
        }
        if !resto.is_empty() {
            let mut v = nucleo::voz::Voz::carregar(&nucleo::voz::caminho_modelo())?;
            for a in resto {
                let mut r = hound::WavReader::open(a)?;
                anyhow::ensure!(r.spec().sample_rate == 16000 && r.spec().channels == 1, "{a}: precisa ser WAV 16 kHz mono");
                let x: Vec<f32> = r.samples::<i16>().map(|s| s.map(|v| v as f32 / 32768.0)).collect::<Result<_, _>>()?;
                d::observar(&mut v, &x, chrono::Utc::now())?;
            }
        }
        let sug = d::sugestoes();
        println!("{} voz(es) sugerida(s) · trechos em {}", sug.len(), d::pasta().display());
        for s in sug {
            println!("  #{} · {:.0} s em {} falas · {} → {} · {} trecho(s)", s.id, s.segundos, s.falas, s.primeiro, s.ultimo, s.amostras);
        }
        for g in d::grupos() {
            println!("  grupo #{} · {:.0} s · {} falas · {} trecho(s){}", g.id, g.segundos, g.falas, g.amostras.len(), if g.ignorado { " · descartado" } else { "" });
        }
        return Ok(());
    }
    if tem("--microfones") {
        for m in nucleo::audio::microfones()? {
            println!("{} {}\n    id: {}", if m.padrao { "*" } else { " " }, m.nome, m.id);
        }
        println!("(* = padrão de comunicações do Windows; escolhido agora: {})", cfg.dispositivo_mic.as_deref().unwrap_or("padrão"));
        return Ok(());
    }
    if tem("--sessoes") {
        let _ = wasapi::initialize_mta();
        let s = sessoes::situacao();
        println!("segurando o mic: {:?}\ntocando: {:?}\nsessão bloqueada: {}", s.segurando_mic, s.tocando, win::sessao_bloqueada());
        return Ok(());
    }
    if tem("--tela") {
        let espera: u64 = valor("--tela").and_then(|v| v.parse().ok()).unwrap_or(3);
        println!("troque para a janela que quer ler; lendo em {espera} s…");
        std::thread::sleep(std::time::Duration::from_secs(espera));
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
        }
        let foco = win::janela_em_foco().ok_or_else(|| anyhow::anyhow!("nenhuma janela em foco"))?;
        println!("janela: {} · \"{}\"", foco.processo, foco.titulo);
        if let Some(m) = tela::vetada(&cfg, &foco, None) {
            println!("VETADA: {m} — nada seria registrado");
            return Ok(());
        }
        let ocr = tela::Ocr::novo().map_err(|e| println!("(OCR indisponível: {e})")).ok();
        if tem("--ocr") {
            let o = ocr.ok_or_else(|| anyhow::anyhow!("sem OCR"))?;
            let t = std::time::Instant::now();
            let f = tela::capturar_janela(foco.hwnd).ok_or_else(|| anyhow::anyhow!("não capturou o frame"))?;
            let linhas = o.ler(&f)?;
            println!("OCR ({}) · frame {}x{} · {} linhas em {} ms", o.idioma, f.largura, f.altura, linhas.len(), t.elapsed().as_millis());
            for l in linhas.iter().take(8) {
                println!("  | {}", l.chars().take(120).collect::<String>());
            }
            return Ok(());
        }
        let uia = tela::Uia::novo()?;
        let t = std::time::Instant::now();
        let l = tela::ler_janela(&uia, ocr.as_ref(), &foco, &mut tela::Memoria::default())
            .ok_or_else(|| anyhow::anyhow!("sem leitura"))?;
        if let Some(m) = tela::vetada(&cfg, &foco, l.url.as_deref()) {
            println!("VETADA: {m} — nada seria registrado");
            return Ok(());
        }
        println!("fonte: {} · url: {:?} · {} linhas em {} ms", l.fonte, l.url, l.texto.len(), t.elapsed().as_millis());
        for linha in l.texto.iter().take(40) {
            println!("  | {}", linha.chars().take(160).collect::<String>());
        }
        if l.texto.len() > 40 {
            println!("  | … (+{} linhas)", l.texto.len() - 40);
        }
        return Ok(());
    }
    if tem("--fila") {
        let f = Fila::abrir(&pasta_dados().join("saida.sqlite"))?;
        let (a, o) = f.pendentes()?;
        println!("esperando envio: {a} trecho(s) de áudio, {o} registro(s) de tela");
        return Ok(());
    }

    if cfg.token.is_empty() {
        log::warn!("sem MEMORIA_TOKEN: a captura roda, mas a fila só esvazia quando o token for definido");
    }
    let captura = Captura::iniciar(cfg)?;
    println!("capturando — Enter para parar ({}).", captura.estado.resumo());
    let estado = captura.estado.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(30));
            if estado.deve_parar() {
                break;
            }
            log::info!("{}", estado.resumo());
        }
    });
    if let Some(s) = valor("--por").and_then(|v| v.parse::<u64>().ok()) {
        std::thread::sleep(std::time::Duration::from_secs(s));
    } else {
        let mut linha = String::new();
        let _ = std::io::stdin().lock().read_line(&mut linha);
    }
    println!("{}", captura.estado.resumo());
    if let Some(e) = captura.estado.ultimo_erro.lock().unwrap().clone() {
        println!("último aviso: {e}");
    }
    captura.parar();
    Ok(())
}

# Captura no PC: Memória Ambiente (Windows)

O daemon em Rust ouve o microfone e o áudio do sistema e lê o texto da tela. Tudo o que captura vai para uma fila
durável, e dela para o cérebro (`../cerebro`). O app de bandeja (Tauri 2) liga e desliga cada fonte, tem o modo
privado e abre o painel com as abas Hoje, Perguntar e Ajustes.

```
captura/
  nucleo/    biblioteca + captura-cli (o daemon)
  bandeja/   app Tauri 2 na bandeja (usa o nucleo)
```

## Como rodar

Pré-requisitos (já instalados nesta máquina):
- Rust (MSVC) e VS Build Tools.
- WebView2.
- O modelo Silero VAD em `%LOCALAPPDATA%\MemoriaAmbiente\modelos\silero_vad.onnx`. Ele vem da v6.3 do
  snakers4/silero-vad; sem ele, a captura usa um detector por energia, que é pior.

**Jeito rápido:** o atalho **Memória Ambiente** da Área de Trabalho roda `..\iniciar.ps1`, que liga o cérebro escondido (se ainda não estiver no ar; log em `%LOCALAPPDATA%\MemoriaAmbiente\cerebro.log`) e abre a bandeja com o painel. O atalho usa a build otimizada: depois de mudar o código, rode `cargo build --release -p bandeja`.

No terminal:

```powershell
# 1. o cérebro (outra janela)
cd ..\cerebro; npm start

# 2a. a bandeja
cd captura; cargo run -p bandeja

# 2b. ou só o daemon no terminal
cargo run -p nucleo --bin captura-cli               # Enter para parar
cargo run -p nucleo --bin captura-cli -- --por 60   # roda 60 s
```

### O token do cérebro

A captura procura o token nesta ordem e usa o primeiro que achar:
1. `MEMORIA_TOKEN` no ambiente.
2. `%APPDATA%\MemoriaAmbiente\config.json`.
3. O `..\cerebro\.env`, só em desenvolvimento; `MEMORIA_ENV` aponta para outro arquivo.

Na bandeja, ele também pode ser colado em **Ajustes**.

Os arquivos ficam em:
- `%APPDATA%\MemoriaAmbiente\config.json`: chaves ligadas, listas de privacidade, modo do microfone.
- `%LOCALAPPDATA%\MemoriaAmbiente\saida.sqlite`: a fila de envio.
- `%LOCALAPPDATA%\MemoriaAmbiente\captura.log`: o log da bandeja.

O build vai para `%LOCALAPPDATA%\MemoriaAmbiente\target`, fora do OneDrive (`.cargo/config.toml`).

### Testes rápidos do daemon

| Comando | O que mostra |
|---|---|
| `captura-cli --info-vad` | entradas e saídas do Silero e uma medição (silêncio ≈ 0,03) |
| `captura-cli --sessoes` | quem está segurando o mic, quem está tocando áudio, se a sessão está bloqueada |
| `captura-cli --tela 3` | espera 3 s e lê a janela em foco por UIA (ou OCR), sem enviar nada |
| `captura-cli --tela 3 --ocr` | o mesmo, forçando o OCR do Windows |
| `captura-cli --fila` | o que está esperando envio |
| `--sem mic` / `--sem sistema` / `--sem tela` | desliga uma fonte nesta execução |
| `--mic-sempre` | envia o mic também fora de chamada (ver "Política do microfone") |

Testes de unidade: `cargo test -p nucleo` (9: cortador, fila, listas de privacidade, linhas novas, dHash).

## Como funciona

### Ouvir (`audio.rs`, `cortador.rs`, `vad.rs`, `sessoes.rs`)

- **Dois canais, nunca misturados.** O mic é o dispositivo padrão de *comunicações*. O áudio do sistema é o
  loopback do dispositivo de saída padrão. O Windows converte os dois para 16 kHz mono.
- **Corte da fala.** O Silero VAD v6.3 (ONNX) analisa janelas de 32 ms. Um trecho é cortado quando acontece uma
  destas condições:
  - pausa de 1 s depois de 15 s de fala;
  - 3 s de silêncio;
  - 60 s de fala.

  Cada trecho guarda um respiro de 0,3 s antes e depois. Ele vira WAV na memória e entra na fila.
- **Chamada ou mídia.** O `IAudioSessionManager2` mostra quem está usando o mic. Se outro processo o segura
  (Teams, Meet no navegador, Zoom, WhatsApp…), é uma chamada. Áudio tocando sem chamada é mídia (YouTube, Spotify)
  e não é transcrito.
- **Troca de dispositivo.** Se você troca o fone, o canal reabre sozinho.
- **Bloqueio.** Com a sessão do Windows bloqueada, tudo pausa.

### Microfone: chamadas e conversas presenciais (`voz.rs`)

O microfone ouve todo mundo ao redor. A **regra do interlocutor** decide de quem é cada fala, no próprio PC:

- **Cadastro (uma vez).** Em *Ajustes → Minha voz*, você lê um texto por 30 s.
  - O modelo **WeSpeaker ResNet34-LM** (ONNX, 26 MB) transforma a fala num vetor de 256 números, salvo em
    `%APPDATA%\MemoriaAmbiente\minha_voz.json`. O áudio do cadastro é descartado.
  - O cadastro também **calibra o limiar**: o quanto a sua própria voz varia entre janelas de 1,5 s.
  - O botão *Testar (6 s)* grava uma fala nova e diz se é você (semelhança e limiar) ou, se não for, com quem parece.
- **Vozes de outras pessoas (opcional, com a autorização delas).** Em *Ajustes → Vozes de outras pessoas*, digite o
  nome e a pessoa lê o mesmo texto por 30 s. Cada pessoa ganha um bloco igual ao seu: *Regravar*, *Testar (6 s)*
  ("É João ✓" ou "Não reconheci como João", com semelhança e limiar) e *Apagar*.
  - Fica só o vetor, com o nome, em `%APPDATA%\MemoriaAmbiente\vozes_pessoas.json`.
  - O cadastro é recusado se a voz for parecida demais com a sua ou com a de outra pessoa já cadastrada
    (semelhança ≥ 0,7). Recadastrar o mesmo nome substitui.
  - Nomes reservados ("Eu", "outra pessoa", "os outros", "ambiente") não são aceitos.
- **Em cada trecho do mic:**
  - janelas de 1,5 s (passo de 0,5 s) com fala são comparadas com todas as vozes conhecidas (a sua e as cadastradas);
  - cada janela fica com a voz que passa do próprio limiar com mais folga; se nenhuma passa, é "outra pessoa";
  - o trecho é cortado em **turnos** "Eu", "<nome>" e "outra pessoa" (turnos menores que 1 s se juntam ao vizinho);
  - cada turno vai sozinho para a transcrição, já com o falante certo. O nome vira participante do episódio no
    cérebro, e "o que o João falou…?" passa a funcionar para conversas presenciais.
- **Onde roda.** O cálculo de áudio (fbank Kaldi: 80 bandas, Hamming, CMN) é feito em Rust. A identificação roda
  numa thread própria (`voz`), para não travar a leitura do microfone.

| Modo (`modo_mic`) | Fora de chamada | Em chamada |
|---|---|---|
| `so_em_chamada` (padrão) | descartado no PC | sobe, com turnos Eu/outra pessoa se houver voz cadastrada |
| `ambiente` (*Conversas presenciais*, no menu ou em Ajustes) | sobe **só se a sua voz aparecer** (≥ 1 s), com até 2 min de contexto antes (guardado em memória, nunca em disco) e depois. Conversas sem você são descartadas no PC. App = "Presencial" | igual |
| `sempre` (*Tudo ao meu redor*) | tudo sobe, com turnos Eu/nome/outra pessoa (ou "ambiente" se não houver voz nenhuma cadastrada) | igual |

O loopback (áudio do sistema) continua subindo só em chamada, como "os outros".

`limiar_voz` no `config.json` substitui o limiar calibrado.

Para conferir o modelo e os turnos com arquivos:
- `captura-cli --info-voz`
- `captura-cli --voz-comparar eu.wav [Nome=pessoa.wav …] a.wav …` (perfis temporários: `eu.wav` é "Eu",
  cada `Nome=arquivo.wav` é uma pessoa; nada é salvo)

Teste com as vozes do Windows (Maria = dona, Zira = outra):
- Maria, outra frase: semelhança 0,92.
- Zira: semelhança 0,07.
- Conversa Maria → Zira → Maria de 21,5 s: turnos corretos, com cortes a menos de 1 s das trocas reais. A análise
  levou 1,2 s.
- Com a Zira cadastrada como pessoa (16/12/2026): a mesma conversa saiu **Eu 0–8,5 s · Zira 8,5–15,5 s · Eu
  15,5–21,5 s**. Com só a Zira cadastrada, a Maria saiu como "outra pessoa" (semelhança 0,19).

#### Vozes frequentes sem nome (`desconhecidas.rs`)

Serve para dar nome a uma voz que fala muito perto do microfone sem que ninguém precise ler o texto do cadastro.

**Como uma voz entra.**
- Entram só os turnos "outra pessoa" do microfone que **sobem** para a transcrição. O que é descartado ou fica retido
  no modo `ambiente` não entra.
- Cada turno é cortado em pedaços de ~6 s. Assim, duas pessoas sem cadastro conversando não se misturam num vetor só.
- Cada pedaço vira um vetor e cai no grupo mais parecido (cosseno ≥ 0,5 com o centro do grupo) ou abre um grupo novo.
  O centro é a média ponderada pelos segundos.
- Grupos com centros parecidos (≥ 0,6) se juntam.

**Arquivos.** Os grupos ficam em `%LOCALAPPDATA%\MemoriaAmbiente\vozes_desconhecidas\grupos.json`. Para você ouvir,
cada grupo guarda até **3 trechos de 6 s** em WAV, na mesma pasta: os mais parecidos com o centro.

**Quando aparece no painel.** Com **≥ 2 min de fala em ≥ 5 turnos**, o painel mostra o aviso *"1 voz frequente sem
nome: ouvir e dar nome"* e a seção *Ajustes → Vozes frequentes sem nome*. Ali você ouve os trechos e escolhe uma de
duas opções:
- **Salvar com este nome.**
  - O centro do grupo vira uma pessoa em `vozes_pessoas.json`, como num cadastro.
  - O limiar é calibrado com janelas de 1,5 s dos trechos.
  - O nome é recusado se a voz parecer a sua ou a de outra pessoa já cadastrada (≥ 0,7).
  - Se o nome já existe, a voz entra como **mais uma referência** da mesma pessoa. Isso ajuda, porque o microfone de
    longe soa diferente da gravação lendo o texto.
  - O grupo e os trechos são apagados.
- **Não reconheço.** Os trechos são apagados. O grupo continua sem áudio, para a voz não ser sugerida de novo.

**Limites.**
- Grupos sem a voz há 7 dias somem com os trechos. No máximo 40 grupos.
- As falas de antes do nome continuam como "outra pessoa" no histórico.

Para testar com arquivos:
- `captura-cli --vozes-frequentes [a.wav …]`: cada arquivo entra como um turno, gravando na pasta real. Para testar
  sem mexer nela, rode com `LOCALAPPDATA`/`APPDATA` apontando para outra pasta.
- `captura-cli --vozes-frequentes --nomear ID Nome`.

Teste com as vozes do Windows (17/12/2026), em pasta isolada:
- Zira 125 s e Maria 95 s caíram em **dois grupos**. Só a Zira passou do limite e foi sugerida.
- Nomeada pelo painel: limiar 0,36 e consistência 0,96, com trechos apagados.
- Nome reservado ("eu") foi recusado.
- Uma voz descartada que voltou a falar não foi sugerida de novo nem teve áudio guardado.

**Avise sua equipe** que o app ouve as conversas presenciais (LGPD). A voz é um dado biométrico: cadastre a de
alguém só com o consentimento da pessoa, e apague quando ela pedir (botão *Apagar* ao lado do nome). Os trechos das
vozes frequentes duram no máximo 7 dias. As gravações (abaixo) também ficam só no PC.

Modelo de voz: [Wespeaker/wespeaker-voxceleb-resnet34-LM](https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM),
licença CC-BY-4.0.

### Ver (`tela.rs`)

- **Quando lê.** A tela é lida por evento, no máximo uma vez por segundo:
  - troca de janela ou de título;
  - pausa de 1,5 s depois de digitar, clicar ou rolar;
  - cópia para a área de transferência.
- **De onde vem o texto.** Primeiro da árvore de **UI Automation**, com orçamento de 300 ms e até 4000 nós: textos,
  valores de campos e a URL na barra do navegador. Campos de senha (`IsPassword`) nunca são lidos. Se a árvore der
  menos de 40 caracteres, entra o **OCR do Windows** em pt-BR: a janela é copiada na memória e o dHash descarta
  frames repetidos.
- **O frame morre na hora.** Só o texto sobrevive, e só as **linhas novas** daquela janela sobem.
- **Nunca capturados:**
  - gerenciadores de senha;
  - bancos;
  - gov.br;
  - Ventture Health e prontuários;
  - janelas InPrivate ou anônimas;
  - o próprio painel. Desde 18/12/2026, por decisão do usuário, ele **aparece em prints e no compartilhamento de
    tela**: a proteção `WDA_EXCLUDEFROMCAPTURE` foi retirada. Para o app não ler o próprio painel, a captura
    ignora a janela dele quando está em foco. O OCR também é pulado enquanto o painel aberto cobre parte da janela
    em foco (`win::painel_sobre`). A leitura por UI Automation continua, porque só lê a janela-alvo.

  As listas ficam no `config.json`.

### Gravações (`gravacoes.rs`)

Desde 18/12/2026, por decisão do usuário, o áudio de **todo trecho que vai para a transcrição** também fica no PC
por `dias_gravacao` dias (padrão **7**; `0` desliga). Isso inclui o microfone e o áudio do sistema em chamadas.
Vídeos, música e o que é descartado no PC continuam sem ser guardados.

**Arquivos.**
- O áudio fica em `%LOCALAPPDATA%\MemoriaAmbiente\gravacoes\AAAA-MM-DD\<id>.wav`, em 16 kHz mono. Ocupa uns
  350 MB por dia com 3 h de fala.
- O índice por horário fica em `gravacoes.db`.
- O `<id>` é o mesmo do trecho no cérebro (`observacoes.meta->>trecho`). É isso que liga o som ao texto.
- O que passa de 7 dias é apagado sozinho, uma vez por hora.
- O áudio de antes de 18/12/2026 não existe: até ali ele era apagado depois de transcrito.

**Como pedir.**
- Na aba *Perguntar*, escreva o pedido, por exemplo *"quero a gravação do dia 18/12 das 15 às 16h"*, *"áudio de
  ontem à tarde"* ou *"ouvir hoje às 15h"*. Ele é entendido no próprio painel (`ui/periodo.js`) e não vai para o
  cérebro.
- Só vira pedido de gravação o que tem uma palavra de áudio e um dia ou horário. Sem isso, é uma pergunta normal.
- Cada episódio da aba *Hoje* tem também um botão **▶ Ouvir**.

**O que aparece.**
- Um player por hora cheia. Microfone e chamada saem misturados e os silêncios maiores que 1,5 s viram 1 s
  (`disposicao`). O áudio vem do protocolo interno `http://gravacao.localhost/periodo?de=…&ate=…`, com até 2 h por
  pedido.
- O texto do período, que vem de `GET /falas` no cérebro. Clicar numa frase toca o áudio daquele ponto.
- Os botões *Salvar áudio (WAV) em Downloads* e *Apagar o áudio deste período*. Apagar não mexe no texto.

**Avise as pessoas** que o áudio fica guardado por 7 dias (LGPD).

### Enviar (`fila.rs`, `envio.rs`)

A fila é um SQLite em modo WAL e sobrevive a quedas e reinícios.

| Tipo | Rota |
|---|---|
| Áudio | `POST /transcrever`: WAV no corpo, metadados em `x-memoria-meta` |
| Tela | `POST /ingerir` |

Como cada resposta é tratada:

| Resposta | O que acontece |
|---|---|
| 2xx | o item sai da fila |
| Erro de rede, 5xx, 401 ou 503 | nova tentativa em 5 s, 10 s, 20 s… até 5 min |
| 400, 413 ou 422 | o item é descartado e o motivo vai para o aviso do painel |

O áudio só existe em trânsito: o que não sai em 30 min (`audio_espera_max_min`) é apagado.

### Bandeja (`bandeja/`)

| Onde | O que tem |
|---|---|
| Menu | status · Microfone · Áudio do sistema · Tela · Modo privado · Abrir painel · Iniciar com o Windows · Sair |
| Atalhos | **Ctrl+Alt+M** abre o painel · **Ctrl+Alt+P** liga e desliga o modo privado (o ícone fica cinza) |
| Painel: Hoje | episódios do dia por importância |
| Painel: Perguntar | resposta com citações clicáveis; abrir uma fonte conta como "aberta" |
| Painel: Ajustes | cérebro, token, fila, último aviso |

- O painel só chama comandos do próprio app (`situacao`, `alternar`, `configurar`, `hoje`, `perguntar`,
  `segmento`). O token do cérebro nunca chega à página.
- Fechar o painel só o esconde. Uma segunda instância abre o painel da primeira.
- Instalador: `cargo install tauri-cli --version "^2"` e depois `cargo tauri build` dentro de `bandeja/` (NSIS).
  Ainda não foi gerado.

## O que foi verificado nesta máquina (14/12/2026)

- **VAD.** O Silero carrega. Entradas: `input [-1,-1]`, `state [2,-1,128]`, `sr`. Medições: silêncio 0,033 e tom
  puro 0,339, abaixo do limiar de 0,5.
- **Tela.**
  - O UIA leu o Chrome (202 linhas em 301 ms, URL incluída).
  - O OCR em pt-BR leu uma janela de 1936×1056 em 205 ms (152 linhas).
- **Ponta a ponta.**
  - A bandeja abriu o mic (Logi C270) e o loopback.
  - Os trechos do mic fora de chamada foram descartados no PC.
  - A tela chegou ao cérebro e virou episódios em `/hoje`.
- **Sem chave de ASR.** `/transcrever` respondeu 503 e o PC manteve o áudio na fila.
- **Transcrição pela OpenAI.** Uma fala de 11 s em pt-BR (voz Maria do Windows) voltou certa em 1,8 s, por US$ 0,0008. O nome "Ventture" só saiu certo com `OPENAI_PALAVRAS`.

## Limites conhecidos e próximos passos

- **Windows 10 (19045).** O *process loopback* em modo EXCLUDE do desenho exige o Windows 11. Aqui o loopback é o
  do dispositivo inteiro; o app não toca som, então não há eco de si mesmo.
- **Regra do interlocutor:** feita em 15/12/2026, mas só testada com vozes sintéticas. Vozes reais e ambientes com ruído precisam de teste; o limiar pode ser ajustado.
- **WAV em vez de Opus.** Fica para depois, porque o tráfego hoje é local.
- **Fora desta versão:** cancelamento de eco (AEC3), YAMNet (fala × música), RapidOCR (3º nível do OCR) e o
  watchdog por Tarefa Agendada.
- **Windows.Graphics.Capture.** O desenho pede WGC; aqui a cópia é por GDI (BitBlt). Funciona para o OCR, mas
  janelas aceleradas por GPU às vezes saem pretas. Nesse caso a leitura fica só com o UIA.

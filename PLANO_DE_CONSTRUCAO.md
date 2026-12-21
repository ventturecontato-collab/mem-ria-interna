# PLANO DE CONSTRUÇÃO — Memória Ambiente (MVP desktop)

## 1. O que é
Um app de desktop (Windows e macOS) que fica ligado o dia todo e registra duas fontes, cada uma com
liga/desliga próprio:
- **Microfone**: transcreve tudo o que é falado perto do computador.
- **Tela**: acompanha o que o usuário faz: app em foco, janela, URL e texto visível.

Tudo vira uma memória pesquisável organizada por dia, conversa, atividade, pessoa e tags. O usuário pergunta em
linguagem natural e recebe sempre uma resposta neste formato:

> **Quando** · **Com quem** · **Onde** (app/site) · **Pontos principais** · **Trecho-fonte** (com horário)

## 2. Escopo do MVP
**Entra**
- Captura contínua de microfone e de tela, com toggles independentes, "Pausar tudo" e atalho global.
- Transcrição local em português; OCR local da tela.
- Agrupamento automático em *conversas* (áudio) e *blocos de atividade* (tela).
- Enriquecimento de conversas: título, resumo, participantes citados, tags, pontos, ações.
- Base local com busca vetorial + palavra-chave; perguntas respondidas com o formato acima e trecho citado.
- Identificar vozes por conversa e permitir que o usuário dê nome a elas ("Falante 2 = João").
- Linha do tempo por dia; lista de apps/sites excluídos; mascaramento de dados sensíveis.
- Instaladores para Windows (`.msi`) e macOS (`.dmg`).

**Não entra agora**
- Celular, dispositivo físico, sincronização na nuvem, multiusuário.
- Gravar áudio bruto ou vídeo da tela.
- Integrações (agenda, e-mail, CRM), lembretes proativos, assinatura/notarização dos instaladores.

## 3. Stack e por quê
| Camada | Escolha | Motivo |
|---|---|---|
| App/UI | **Tauri 2** (Rust) + React + TypeScript + Vite | Leve para ficar ligado o dia todo; tray nativo em Win/mac |
| Motor | **Sidecar Python 3.11** + FastAPI (empacotado com PyInstaller) | Ecossistema de áudio, OCR e ML maduro |
| Captura de áudio | `sounddevice` (PortAudio: WASAPI/CoreAudio) | Multiplataforma, baixa latência |
| Detecção de fala | Silero VAD (ONNX) | Evita transcrever silêncio; leve |
| Transcrição | `faster-whisper` int8 (`small` padrão; `large-v3-turbo` em máquina forte) | Local, bom em PT-BR |
| Voz → pessoa | Embeddings de voz (ECAPA/ONNX) + clustering | Responde "com quem" |
| Captura de tela | `mss` | Rápido, multi-monitor |
| Janela em foco | Windows: `pywin32` + `psutil`; macOS: `pyobjc` (NSWorkspace, Quartz) | App, título, URL |
| OCR | Windows.Media.Ocr (`winocr`) / Apple Vision (`ocrmac`); fallback RapidOCR | OCR nativo é rápido e grátis |
| Embeddings | `intfloat/multilingual-e5-small` (local) | Multilíngue, 384 dim, leve |
| Banco | SQLite + `sqlite-vec` + FTS5 | Um arquivo local, busca híbrida |
| LLM | API Anthropic, `claude-opus-5-5` (SDK `anthropic`) | Enriquecimento e respostas estruturadas |
| Segredos | `keyring` (cofre do SO) | Chave da API fora do banco |

## 4. Estrutura da pasta
```
memoria ambiente/
  PLANO_DE_CONSTRUCAO.md
  app/                          # Tauri 2 + React + TS
    src-tauri/
      src/main.rs               # tray, toggles, atalho global, spawn/kill do sidecar, token
      tauri.conf.json           # externalBin do sidecar; Info.plist (Microfone, Gravação de Tela)
    src/
      pages/Perguntar.tsx
      pages/LinhaDoTempo.tsx
      pages/Pessoas.tsx
      pages/Configuracoes.tsx
      lib/api.ts                # cliente do sidecar (porta + token vindos do Tauri)
  sidecar/
    pyproject.toml              # ruff, mypy, pytest
    memoria/
      main.py                   # sobe FastAPI e os workers
      api.py
      config.py                 # caminhos por SO, settings
      db.py  schema.sql
      audio/capture.py  audio/vad.py  audio/sessions.py  audio/stt.py  audio/speakers.py
      screen/capture.py screen/window.py screen/ocr.py   screen/activity.py screen/privacy.py
      memory/embed.py   memory/index.py memory/enrich.py
      ask/query.py      ask/llm.py      ask/schemas.py
    tests/
      fixtures/audio/           # 3 conversas reais em PT-BR (gravadas pelo time)
      fixtures/screen/          # screenshots com acentos, multi-monitor, app excluído
      eval/perguntas.yaml       # 25 perguntas com respostas esperadas
  docs/ARCHITECTURE.md
```

**Atenção — OneDrive:** esta pasta está na Área de Trabalho, que sincroniza com o OneDrive. O código pode ficar
aqui, mas `.venv/`, `node_modules/`, `src-tauri/target/` e `models/` devem ser excluídos da sincronização, e o
banco de dados **nunca** fica nesta pasta (ver seção 6).

## 5. Como os dados fluem
```
Tauri (tray, UI) ──HTTP 127.0.0.1:<porta aleatória> + token──▶ Sidecar
                                                                 │
 ÁUDIO  mic → ring buffer → VAD → segmento → fila → STT → segments
                               └─ 5 min sem fala → fecha conversa → speakers → enrich (API) → chunks
 TELA   a cada 2 s: screenshot → mudou (dHash) ou trocou janela? → privacy → OCR → activity (mesmo app/janela)
                               └─ bloco fecha ao trocar de janela/app → chunks
 MEMÓRIA chunks → embeddings locais → chunks_vec + chunks_fts
 PERGUNTA planejar (API) → busca híbrida local → responder (API, só os trechos) → valida citações → UI
```
Regras:
- Cada fonte é um worker independente; desligar uma não afeta a outra. A captura nunca espera o STT/OCR (filas).
- Áudio bruto nunca vai para o disco. Screenshots só se `keep_screenshots` estiver ligado (padrão desligado;
  webp reduzido, apagado após N dias).
- Texto de tela nunca é enviado em bloco para a API. Só trechos recuperados para uma pergunta.
- "Modo 100% local" desliga o enriquecimento por API (busca continua funcionando).

## 6. Modelo de dados (`schema.sql`)
```
conversations(id, day, started_at, ended_at, title, summary, tags_json, participants_json,
              key_points_json, action_items_json, enriched_at)
segments(id, conversation_id, started_at, ended_at, speaker_id, text, confidence)
speakers(id, label NULL, voiceprint BLOB, created_at)
activities(id, day, started_at, ended_at, app, window_title, url, monitor, text)
screenshots(id, activity_id, ts, path)                       -- opcional
chunks(id, source 'audio'|'screen', conversation_id, activity_id, started_at, ended_at,
       app, speaker_ids_json, text)
chunks_fts  USING fts5(text, tokenize='unicode61 remove_diacritics 2')
chunks_vec  USING vec0(embedding float[384])
settings(key, value)   -- audio_enabled, screen_enabled, keep_screenshots, retention_days,
                       -- excluded_apps, excluded_domains, whisper_model, local_only
```
Índices em `day`, `started_at`, `app`. Banco em `%APPDATA%\MemoriaAmbiente\` (Windows) e
`~/Library/Application Support/MemoriaAmbiente/` (macOS).

## 7. API do sidecar
| Método | Rota | Uso |
|---|---|---|
| GET | `/status` | estado de cada fonte, filas, último erro |
| POST | `/sources/{audio\|screen}/{on\|off}` | toggles |
| POST | `/pause_all` · `/resume_all` | pausar tudo |
| POST | `/ask` `{question}` | resposta estruturada |
| GET | `/search?q=&from=&to=&source=&app=` | busca crua (debug e UI) |
| GET | `/days` · `/days/{day}` | linha do tempo (conversas + atividades) |
| GET/PATCH | `/speakers` · `/speakers/{id}` | nomear vozes |
| GET/PATCH | `/settings` | configurações |
| DELETE | `/days/{day}` · `/conversations/{id}` · `/activities/{id}` | apagar memória |

Toda rota exige header `X-Token`; o sidecar recusa conexões fora de `127.0.0.1`.

## 8. Perguntas e LLM (`ask/`)
1. **Planejar** (saída estruturada): `{search_queries[], date_from, date_to, people[], apps[], sources[]}`.
   A data/hora atual vai no prompt para resolver "terça passada", "hoje de manhã".
2. **Recuperar**: sqlite-vec + FTS5, fusão por RRF, filtros; top 20 chunks com metadados da conversa/atividade
   e de atividades que se sobrepõem no tempo (cruza fala × tela, ex.: nomes visíveis numa chamada de vídeo).
3. **Responder**: `client.beta.messages.parse(..., output_format=Answer)` com Pydantic:
   ```
   Answer{ found: bool, summary: str,
           occurrences: [{ source, conversation_id | activity_id, when, with_whom[], app,
                           key_points[], quotes: [{chunk_id, text, timestamp}] }] }
   ```
   O código descarta qualquer `chunk_id`/id que não esteja entre os chunks enviados. `found=false` → a UI diz
   "não encontrei" (nunca inventa).

Detalhes:
- Modelo `claude-opus-5-5`; `output_config.effort`: `low` (planejar, enriquecer), `medium` (responder).
  Trocar o enriquecimento para `claude-haiku-5-5` reduz custo: fica como configuração.
- `betas=["server-side-fallback-2026-07-01"]` + `fallbacks="default"`; checar `stop_reason == "refusal"` antes de ler.
- Prompt caching: system prompt fixo com `cache_control`; data atual e pergunta depois do breakpoint;
  conferir `usage.cache_read_input_tokens` > 0 a partir da 2ª pergunta.
- Credenciais em desenvolvimento: `ant auth login   # ou defina ANTHROPIC_API_KEY`. No app instalado, a chave é
  digitada em Configurações e guardada no cofre do SO.

## 9. Privacidade e segurança (requisitos, não opcionais)
- Indicador sempre visível no tray do que está gravando (ícones distintos: tudo, só áudio, só tela, pausado).
- Apps/sites excluídos (padrão: gerenciadores de senha, bancos, janelas anônimas/privadas) não geram nenhum registro.
- Mascarar antes de salvar: CPF, cartão, e-mail (opcional), campos de senha.
- Apagar por dia/conversa/atividade; retenção configurável (`retention_days`).
- Primeira execução: tela de consentimento explicando o que é capturado e o que vai para a API.
- Nada sai da máquina além das chamadas à API Anthropic, com apenas trechos.

## 10. Metas de desempenho (máquina de referência: i5 8ª geração ou Apple M1, 8 GB)
- CPU média < 15% com as duas fontes ligadas em uso normal; < 3% com tela parada e silêncio.
- RAM do sidecar < 1,5 GB. Disco (só texto) < 200 MB/dia.
- Fala transcrita em até 2 min depois de dita; pergunta respondida em < 10 s.

Metas a validar nas sprints 1 e 2; ajustar modelo Whisper e intervalo de screenshot se não baterem.

## 11. Ambiente de desenvolvimento
- **Windows**: Rust (rustup), Node 20+, Python 3.11, Visual Studio Build Tools (C++), WebView2;
  pacote de idioma Português (Brasil) com OCR instalado no Windows.
- **macOS**: Xcode Command Line Tools, Rust, Node 20+, Python 3.11; conceder Microfone e Gravação de Tela ao
  terminal em desenvolvimento e ao app instalado.
- Sidecar: `cd sidecar && python -m venv .venv && pip install -e .[dev] && python -m memoria.main`
- App: `cd app && npm install && npm run tauri dev`
- Qualidade: `ruff`, `mypy`, `pytest` no Python; `eslint` + `prettier` no TS; `cargo clippy` no Rust.
- Excluir do OneDrive: `.venv/`, `node_modules/`, `src-tauri/target/`, `models/`.

## 12. Sprints (≈ 2 semanas cada)
**Sprint 1 — Áudio vira texto**
- `config`, `db`, `schema.sql`, `audio/capture`, `vad`, `sessions`, `stt`; `/status`, toggle de áudio.
- Aceite: 8 h ligado sem perder segmentos; STT atrasado não trava a captura; desligar corta em < 1 s;
  troca de microfone (fone Bluetooth) não derruba o worker.

**Sprint 2 — Tela vira texto**
- `screen/capture`, `window`, `ocr`, `activity`, `privacy`; toggle de tela; lista de exclusão.
- Aceite: OCR só roda quando a tela muda; app excluído nunca aparece em `activities`; CPF/cartão mascarados;
  funciona com 2 monitores; acentos corretos no OCR.

**Sprint 3 — Memória**
- `memory/embed`, `index`, `enrich`; `/search` sobre as duas fontes.
- Aceite: busca por palavra e por sentido nas fixtures; conversas fechadas ganham título/tags/participantes;
  modo 100% local funciona sem chave de API.

**Sprint 4 — Perguntar + app**
- `ask/*`, `/ask`; Tauri com tray (Microfone, Tela, Pausar tudo, atalho), páginas Perguntar e Linha do tempo,
  Configurações (chave da API, modelo Whisper, exclusões, retenção), tela de consentimento.
- Aceite: eval de 25 perguntas com ≥ 80% de acerto em "quando" e "onde"; nenhuma citação inventada;
  cache de prompt ativo a partir da 2ª pergunta.

**Sprint 5 — Com quem + entrega**
- `audio/speakers`, página Pessoas (ouvir trecho, nomear voz, voz reconhecida nas próximas conversas);
  build `.msi` e `.dmg`; teste em máquina limpa.
- Aceite: ≥ 80% de acerto em "com quem" no eval; instaladores rodam em Windows 10/11 e macOS 13+ sem ambiente de dev.

## 13. Testes
- Unitários (`pytest`): VAD/sessões com áudios-fixture; detecção de mudança e OCR com screenshots-fixture;
  privacidade (exclusão e mascaramento); chunking; busca híbrida com base semeada; validação de citações.
- Eval (`tests/eval/perguntas.yaml`): 25 perguntas sobre as fixtures (fala e tela), com dia, pessoas e app
  esperados; script imprime acerto por campo. Rodar a cada mudança em `ask/` ou `memory/`.
- Resistência: 8 h com as duas fontes ligadas em Windows e macOS, registrando CPU/RAM/disco por hora.
- Ponta a ponta: ter 2 conversas e navegar em 3 apps; desligar só a tela e confirmar que o áudio segue;
  perguntar "o que eu vi sobre X no navegador hoje?" e "o que falei com fulano?" e conferir o trecho-fonte.

## 14. Riscos e decisões em aberto
- **Jurídico (LGPD / gravação de terceiros)**: validar com advogado antes de qualquer uso fora do time.
- **Peso do Whisper em notebooks fracos**: fallback para modelo `base` ou transcrição só quando o PC está ocioso.
- **Permissões do macOS** (Gravação de Tela reaparece após atualizações): tela de diagnóstico no app.
- **OCR em PT-BR no Windows** depende do pacote de idioma: o instalador verifica e orienta.
- Em aberto para o dono do produto: usar Haiku no enriquecimento (custo) e se haverá opção de guardar screenshots.

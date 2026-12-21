# Plano de estudos intensivo (3 semanas) — Memória Ambiente

**Ritmo:** ~2–3 h por dia, 5 dias por semana. Cada tema tem uma fonte principal e, no máximo, uma de apoio.

Cada semana termina com um exercício que já é um pedaço do projeto.

Em Rust e Windows (semana 3), a meta é **entender o código e conseguir revisá-lo**. O domínio fica com quem vai
programar a captura.

Links conferidos em 14/12/2026.

---

## Semana 1 — O "cérebro": banco e busca

| Dia | O que estudar | Onde |
|---|---|---|
| 1 | SQL na prática: CTEs (`WITH`), `row_number() over`, fuso horário (`timestamptz`, `at time zone 'America/Sao_Paulo'`) | Manual do Postgres: [WITH Queries](https://www.postgresql.org/docs/current/queries-with.html) e [Window Functions](https://www.postgresql.org/docs/current/tutorial-window.html) |
| 2 | Supabase: tabelas, **RLS** (cada usuário só vê os próprios dados), Edge Functions | [Documentação do Supabase](https://supabase.com/docs): seções Database, Auth e Edge Functions. Apoio: canal **Supabase** no YouTube |
| 3 | Busca por palavras em português: `tsvector`, `websearch_to_tsquery`, `unaccent` | Manual do Postgres: [Full Text Search](https://www.postgresql.org/docs/current/textsearch.html) |
| 4 | Embeddings (busca por sentido) e **pgvector**: `halfvec`, índice HNSW, operador `<=>` | [README do pgvector](https://github.com/pgvector/pgvector) + [AI & Vectors no Supabase](https://supabase.com/docs/guides/ai) |
| 5 | Busca híbrida (palavras + sentido), **RRF**, rerank, "cabeçalho de contexto" | Artigo [Introducing Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval) (Anthropic) + [documentação da Voyage AI](https://docs.voyageai.com) |

**Exercício da semana**
- No Supabase, criar a tabela `segmentos` com RLS e inserir 50 frases inventadas.
- Fazer a busca RRF (texto + vetor) responder "o que o João falou de preço em novembro?".

---

## Semana 2 — Claude, avaliação e LGPD

| Dia | O que estudar | Onde |
|---|---|---|
| 1 | Claude API: mensagens, saída estruturada (JSON), escolha de modelo (Haiku 5.5 para filtrar e rotear, Sonnet 5.5 em lote, Opus 5.5 para responder) | [Anthropic Academy](https://anthropic.skilljar.com): curso "Building with the Claude API" (grátis) |
| 2 | Prompt caching, Message Batches, `effort`, defesa contra prompt injection (texto capturado da tela nunca é instrução) | [Documentação oficial da Claude](https://platform.claude.com/docs) |
| 3 | Engenharia de prompt e respostas com citação de fonte | [Cursos da Anthropic no GitHub](https://github.com/anthropics/courses): tutorial de prompt engineering |
| 4 | Avaliação ("régua"): perguntas com resposta certa, Recall@10, taxa de acerto | Artigo [Your AI Product Needs Evals](https://hamel.dev/blog/posts/evals/) (Hamel Husain) |
| 5 | LGPD: dados sensíveis (saúde), gravação de terceiros, direito de apagar, transferência internacional (os serviços de transcrição ficam nos EUA) | [Lei 13.709/2018](https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm); se não abrir, buscar "Lei 13.709/2018". Também os guias da [ANPD](https://www.gov.br/anpd), incluindo a Resolução CD/ANPD nº 19/2024 (transferência internacional) |

**Exercício da semana**
- Uma função com Haiku que transforma "o que o João falou mês passado?" em
  `{janela: novembro, entidades: [João], termos: [...]}`.
- 20 perguntas de teste numa planilha, rodadas contra a busca da semana 1.
- Uma página "o que gravamos, de quem, onde fica e por quanto tempo", para levar ao advogado.

---

## Semana 3 — Captura: áudio, fala e Windows

| Dia | O que estudar | Onde |
|---|---|---|
| 1 | Áudio digital, VAD (detectar quando há fala), transcrição, diarização ("quem falou quando") | [Hugging Face Audio Course](https://huggingface.co/learn/audio-course): unidades 1, 5 e 7 (grátis) |
| 2 | Comparar serviços de transcrição em português: custo, erros e alucinação em silêncio | Documentação da [Deepgram](https://developers.deepgram.com) e da [ElevenLabs](https://elevenlabs.io/docs) |
| 3 | Rust essencial: ownership, `Result`, threads e canais | [The Rust Book](https://doc.rust-lang.org/book/), capítulos 1–9 e 16. Apoio: canal [Let's Get Rusty](https://www.youtube.com/@letsgetrusty) |
| 4 | Tauri 2 (app na bandeja do Windows) + captura de som: WASAPI, loopback, process loopback | [Tauri 2](https://v2.tauri.app) + [Loopback Recording](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording) (Microsoft Learn) + exemplo oficial [ApplicationLoopback](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/ApplicationLoopback) |
| 5 | Captura de tela e leitura de texto: Windows.Graphics.Capture, UI Automation, OCR, `WDA_EXCLUDEFROMCAPTURE` | Microsoft Learn: [Screen capture](https://learn.microsoft.com/en-us/windows/uwp/audio-video-camera/screen-capture), [UI Automation Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-uiautomationoverview) e [Windows.Media.Ocr](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr) |

**Exercício da semana**
- Gravar 5 min de conversa e mandar para dois serviços de transcrição. Comparar erros e custo.
- Rodar o exemplo ApplicationLoopback, ou montar um app Tauri mínimo com um botão liga/desliga na bandeja.

---

## Fica para depois que o projeto começar
- Grafo temporal (fatos que mudam com o tempo): artigo do [Zep](https://arxiv.org/abs/2501.13956) e o texto
  [Bitemporal History](https://martinfowler.com/articles/bitemporal-history.html), de Martin Fowler.
- Resolução de entidades: saber que "João", "João Silva" e "joao@" são a mesma pessoa.
- Cancelamento de eco (AEC).
- Classificação de sons (YAMNet).
- RapidOCR.
- Livros longos:
  - *AI Engineering*, de Chip Huyen (O'Reilly, pago);
  - *Designing Data-Intensive Applications*, de Martin Kleppmann (pago).

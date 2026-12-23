# Cérebro: Memória Ambiente (Postgres local)

O "lembrar" e o "perguntar e responder" dos diagramas da equipe (03 e 04), rodando nativo no Windows. É
a primeira fatia do projeto: recebe o que a captura manda, peneira, segmenta, indexa e responde com
citação. A captura (daemon Rust + Tauri) entra depois e conversa com este servidor por HTTP.

## Como rodar

Pré-requisitos já instalados neste PC:
- PostgreSQL 17 (serviço `postgresql-x64-17`);
- pgvector 0.8.7, compilado com o VS 2022 Build Tools;
- Node 24 ou superior. O Node roda TypeScript direto, sem build.

```powershell
cd "memoria ambiente\cerebro"
npm install
npm run migrar                 # cria banco "memoria", papel "memoria_app", tabelas, RLS e a pessoa do .env
npm run semear -- --zerar      # carrega os dias de exemplo (18/11 a 09/12/2026) e processa a fila
npm test                       # 21 testes: redação, janelas, peneira, citações, RLS, imutabilidade
npm run regua                  # Recall@10 / MRR sem modelo (grátis)
npm run perguntar -- --agora 2026-12-14T10:00:00-03:00 "O que o João disse sobre o orçamento mês passado?"
npm run vetorizar              # baixa os modelos locais (1ª vez, ~2,2 GB) e vetoriza o que estiver sem vetor
npm start                      # servidor em http://127.0.0.1:8787 + trabalhador da fila
```

### Vetores e rerank locais (`src/vetores.ts`)

A busca é híbrida: índice de texto (FTS pt_br) + vetor, fundidos por RRF, e depois o rerank. Os dois modelos
rodam **no próprio PC** (ONNX Runtime via `@huggingface/transformers`; GPU pelo DirectML, CPU de reserva).
Nenhum texto sai da máquina para buscar.

| Papel | Modelo | Licença |
|---|---|---|
| vetores (1024 dims, `halfvec`, CLS normalizado; até 2.048 tokens por segmento) | `Xenova/bge-m3` fp16 | MIT |
| rerank dos 40 candidatos (até 512 tokens cada) | `onnx-community/bge-reranker-v2-m3-ONNX` fp16 | Apache-2.0 (BAAI) |

- Os modelos ficam em `%LOCALAPPDATA%\MemoriaAmbiente\modelos\hf` e são baixados por `npm run vetorizar`
  (com o `curl.exe` do Windows). O cérebro nunca baixa nada sozinho; sem os modelos, a busca segue só com o texto.
- O texto vetorizado é `cabecalho + texto`: o cabeçalho traz dia, app, título e participantes.
- Segmentos novos são vetorizados pela fila (`indexar`). `npm run vetorizar` cuida dos antigos e apaga vetores de
  outro modelo (não se comparam).
- `DISPOSITIVO_MODELOS=cpu` força a CPU.
- Cada chamada à GPU leva no máximo ~4 mil tokens (`ORCAMENTO_TOKENS`): um lote de 8 × 2.048 travou a placa e o
  Windows a reiniciou (TDR, `0x887A0006`). Se a GPU cair mesmo assim, o modelo é recarregado na chamada seguinte.
- Medido neste PC (RTX 2060, fp16): 1.062 segmentos em 94 s; vetor da pergunta ~85 ms; rerank de 40 trechos ~1,5 s.

O `.env` (fora do git) guarda:
- as senhas do banco;
- `MEMORIA_USUARIO_ID`, a pessoa;
- `MEMORIA_TOKEN`, o Bearer das rotas.

Opcionais:

| Variável | Efeito |
|---|---|
| `ANTHROPIC_API_KEY` (ou `ant auth login`) | liga o portão (Haiku), o plano (Haiku) e a resposta (Opus). Sem ela, a busca funciona e devolve os trechos sem narrar |
| `DISPOSITIVO_MODELOS` (dml) | onde rodam os vetores e o rerank locais: `dml` (GPU) ou `cpu` |
| `OPENAI_API_KEY` | liga a transcrição (`POST /transcrever`). É lida **só** em `src/transcrever.ts`: a OpenAI serve apenas para transcrever. Sem ela, a rota responde 503 e o PC segura o áudio na fila por até 30 min |
| `ASR_PROVEDOR` (openai) | `openai` ou `deepgram` |
| `OPENAI_MODELO_TRANSCRICAO` (gpt-transcribe) | US$ 0,0045/min. `whisper-1` e os `gpt-4o-*-transcribe` serão desligados pela OpenAI em 26/02/2027 |
| `OPENAI_PALAVRAS` | nomes próprios separados por vírgula, enviados como `keywords[]` (ex.: `Ventture`; sem isso, "Ventture" vira "aventura") |
| `DEEPGRAM_API_KEY`, `DEEPGRAM_MODELO` (nova-3) | provedor alternativo |
| `MEMORIA_SEM_MODELO=1` | desliga a Claude mesmo com chave, para testar sem custo |
| `GAP_EPISODIO_S` (90) | segundos sem fala que fecham um episódio |
| `GAP_TELA_S` (600) | na tela, o mesmo app e título continuam o episódio por até esse tempo |
| `SEGMENTO_MAX_S` (300) | tamanho máximo do segmento |
| `PRAZO_ROTEAR_MS` (3000) | acima disso, a pergunta usa o plano pela regra |
| `MODELO_RESUMO_EPISODIO` (claude-haiku-5-5), `MODELO_RESUMO` (claude-opus-5-5) | os dois passos do supervisor |

## Rotas (só 127.0.0.1, `Authorization: Bearer <MEMORIA_TOKEN>`)

| Rota | Uso |
|---|---|
| `GET /health` | fila e pendências (sem token) |
| `POST /ingerir` `{observacoes:[…]}` | o que o daemon manda: `canal` (mic, loopback ou tela), `ts_inicio`, `ts_fim`, `falante`, `app`, `titulo`, `url`, `texto`, `confianca`, `id` opcional (idempotente) |
| `POST /transcrever` | WAV 16 kHz mono no corpo e `x-memoria-meta` (base64 de JSON: `id`, `canal`, `ts_inicio`, `ts_fim`, `dispositivo`, `app`, `titulo`). O ASR devolve as falas, que recebem horário absoluto e entram pelo `ingerir`. O custo vai para `uso_modelo` (ficha `captura.transcrever`). O áudio não é guardado |
| `POST /perguntar` `{pergunta, agora?}` | resposta + "Busquei por…" + evidências. A pergunta não é guardada |
| `GET /segmentos/:id` | o trecho citado inteiro (conta como "aberta") |
| `GET /hoje?dia=AAAA-MM-DD` | episódios do dia por importância (aba Hoje) |
| `GET /falas?de=ISO&ate=ISO` | o que foi dito no período, com o id do trecho de áudio (ouvir a gravação no painel) |
| `GET /painel?de=AAAA-MM-DD&ate=AAAA-MM-DD` | números do período (aba Painel): tempo de fala por pessoa (duração × fração com voz), fala por hora ou por dia, apps na tela, assuntos; máximo 31 dias |
| `GET /agenda?mes=AAAA-MM` | dias do mês com conversas, segundos de fala e se já existe resumo do dia (aba Agenda) |
| `GET /resumo-dia?dia=AAAA-MM-DD` | o resumo do dia já feito pelo supervisor, sem gerar nada (`resumo: null` se não existe; `atual: false` se houve conversa nova depois) |

## Supervisor: resumo de um período (`src/supervisor.ts`)

"Me dê um resumo do dia de ontem", "como foi minha semana passada?", "resumo de ontem sobre o projeto X" e o botão
**Resumo do dia** da aba Hoje vão pelo `POST /perguntar`. A pergunta é reconhecida pela regra (`pedidoDeResumo`):
- palavra de resumo + período; sem período, vale hoje;
- o que sobra do pedido (um nome, um projeto) vira o **foco**.

Dois passos:
1. **Anotação de cada episódio** (Haiku 5.5, ficha `memoria.resumir_episodio`).
   - Grava em `resumo_episodio` um resumo curto e os fatos: decisão, pendência, valor, problema, ideia. Cada fato
     leva os ids dos segmentos de onde saiu.
   - Roda pela fila (`resumir`) assim que o portão mantém o episódio. O que faltar é anotado na hora do pedido.
   - Um episódio grande vai com até 160 mil caracteres: a fala entra inteira e só a tela é encurtada. Assim o pedido
     fica abaixo de 100 mil tokens, onde o Haiku cobra 5x menos.
2. **Resumo do período** (Opus 5.5, esforço `medium`, ficha `memoria.resumir_periodo`).
   - Lê as anotações do período e monta: visão geral, linha do tempo, decisões, pendências e pessoas.
   - O código confere cada citação (segmento das anotações ou episódio do período) e monta o rótulo; item sem citação
     válida cai.
   - O resultado fica em `resumo_periodo`. Pedir de novo, sem mudança no período, não custa nada.
   - Período máximo: 31 dias.

Medido em 22/12/2026 com o dia 21/12 (33 episódios): 1 min 44 s. Custo: Haiku US$ 0,24 (antes do limite de
160 mil caracteres; dois episódios passaram de 100 mil tokens) + Opus US$ 0,30. Repetido: 61 ms, US$ 0.

## Do desenho da equipe para o local

| Diagrama (Supabase) | Aqui | Na migração para o Supabase |
|---|---|---|
| Postgres sa-east-1 + RLS `auth.uid()` | Postgres 17 local; `auth.users` e `auth.uid()` reproduzidos (lêem `request.jwt.claim.sub`) | políticas e tabelas iguais; apagar o espelho do `auth` |
| Edge Functions `ingerir` / perguntar | `src/servidor.ts` (Node, sem framework) | portar as rotas para Deno; a lógica em `src/*.ts` não depende de Node fora do `pg` |
| pgmq + pg_cron | tabela `fila` com `for update skip locked` + laço em `src/trabalhador.ts` | trocar `enfileirar`/`pegarTrabalho` por pgmq |
| pg_partman | `garantir_particao()` cria a partição mensal ao gravar | pg_partman |

## Correções aplicadas em relação aos diagramas

1. **DDL.** As tabelas particionadas usam `primary key (id, ts_inicio)`, porque o Postgres exige a chave de partição na PK.
2. **SQL da busca.** Cada perna faz `order by pos limit 20` (antes, o `limit` vinha sem ordem). Foi criada a coluna `mencoes`, que faltava. A janela é calculada no dia de São Paulo e inclui o último dia.
3. **Segmentos indexados antes do portão.** Um segmento entra na busca quando completa 5 min, e não quando o episódio fecha. Uma reunião de 2 h fica pesquisável durante a própria reunião.
4. **Retenção por regra fixa.** Não relevante → descartar. Importância ≥ 4 → integral. 1–3 → resumo. O que o modelo sugeriu fica em `episodios.portao`.
5. **Redação no servidor**, antes de gravar o L0: CPF/CNPJ com dígito verificador, cartão com Luhn, JWT, chaves e PIX. A fala só vira texto depois do ASR, então o PC não consegue redigi-la.
6. **"Nunca DELETE" no banco.** `memoria_app` não tem DELETE nas tabelas de memória e não tem UPDATE no L0. "Descartar" tira o episódio da busca, sem apagar.
7. **Eco.** Uma frase do mic igual a uma do loopback em ±2 s fica só uma vez, a do loopback.
8. **Mês como assunto.** "Bonificação de novembro" não vira janela de tempo. "Em novembro" vira.
9. **Datas dos exemplos.** 02/12/2026 é quarta, não terça, e os exemplos de 40 mil estão coerentes entre si.
10. **Citações montadas pelo código.** O rótulo `[seg:id dd/mm hh:mm · app · falante]` vem do banco. O modelo só escolhe ids entre as evidências, e uma frase sem id válido é descartada.

## O que ainda não está aqui

- **Grafo de fatos bitemporais, entidades e resolução de entidades** (dreaming, `captura.sonhar`). Por isso a perna do grafo do RRF ainda não existe.
- **L3 do dia em lote** (Batch às 02:00) e digest das 18:30. Hoje o resumo do dia é feito na hora do pedido, pelo supervisor.
- **Tetos de custo por ficha e por dia.** O custo de cada chamada já é registrado em `uso_modelo`.
- **Expurgo real** do que o portão descarta e do L0 com mais de 12 meses, como pede a LGPD. Falta decidir a política.
- **GLiNER PII.** É Python e precisa de um worker próprio.
- **Outros ASR do bake-off** (Scribe, STT). Há adaptadores da OpenAI (padrão) e da Deepgram; os outros entram com a mesma assinatura em `src/transcrever.ts`. O `gpt-transcribe` devolve o texto do trecho inteiro, sem horário por frase: cada trecho de 15–60 s vira uma fala.
- A captura está em `../captura` (daemon Rust + bandeja Tauri).

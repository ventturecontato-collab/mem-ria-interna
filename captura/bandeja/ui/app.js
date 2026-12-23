// Painel da Memória Ambiente. Tudo passa pelos comandos do app (o token do cérebro fica no Rust).
// Texto vindo do cérebro entra sempre como textContent: nada de innerHTML com dados.
"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...filhos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const f of filhos) if (f != null) e.append(f);
  return e;
}

// mensagem de espera com uma ampulheta girando; quem escrever textContent depois tira a ampulheta
const AMPULHETA = () => el("span", { class: "ampulheta", "aria-hidden": "true" }, "\u23F3");
function esperando(alvo, texto) {
  const e = typeof alvo === "string" ? $(alvo) : alvo;
  // mesma mensagem já na tela: não recria (a animação não reinicia a cada atualização)
  if (e.dataset.esperando === texto && e.querySelector(".ampulheta")) return;
  e.replaceChildren(AMPULHETA(), el("span", { class: "brilho-texto" }, texto));
  e.dataset.esperando = texto;
}

const hora = (iso) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const hojeLocal = () => new Date().toLocaleDateString("sv-SE"); // AAAA-MM-DD no fuso do PC

// ---------------------------------------------------------------- situação e chaves
let situacaoAtual = null;

/** Erro técnico do envio → frase que dá para entender. */
function avisoLegivel(erro) {
  if (/recusou a chave|OPENAI_API_KEY/.test(erro)) return "A OpenAI recusou a chave de transcrição. Confira a chave no .env do cérebro.";
  if (/sem ASR/.test(erro)) return "A transcrição da OpenAI falhou. O áudio está na fila e o app tenta de novo sozinho.";
  return erro;
}

async function atualizarSituacao() {
  try {
    const s = await invoke("situacao");
    situacaoAtual = s;
    $("resumo").textContent = s.resumo;
    $("ponto").classList.toggle("pausa", s.privado || s.bloqueado || !(s.mic || s.sistema || s.tela));
    for (const b of document.querySelectorAll(".chave")) {
      b.setAttribute("aria-pressed", String(Boolean(s[b.dataset.fonte])));
    }
    const avisos = [];
    if (!s.token_ok) avisos.push("Sem token do cérebro: defina em Ajustes.");
    if (s.ultimo_erro) avisos.push(avisoLegivel(s.ultimo_erro));
    $("aviso").hidden = avisos.length === 0;
    $("aviso-texto").textContent = avisos.join(" · ");
    $("aviso").title = s.ultimo_erro ?? ""; // o erro técnico inteiro fica na dica do mouse
    avisoVozes(s.vozes_sugeridas ?? 0);
    vozesSemNome = s.vozes_sugeridas ?? 0;

    if (s.mic && !s.mic_aberto) esperando("mic-aberto", "abrindo o microfone…");
    else $("mic-aberto").textContent = !s.mic
      ? "microfone desligado"
      : `gravando de: ${s.mic_aberto}${
            s.em_chamada
              ? " · em chamada"
              : s.modo_mic === "ambiente"
                ? " · guardando conversas com a sua voz"
                : s.modo_mic === "sempre"
                  ? " · guardando tudo ao seu redor"
                  : " · fora de chamada, a fala é descartada no PC"
          }`;

    $("aj-servidor").textContent = s.servidor;
    $("aj-token").textContent = s.token_ok ? "definido" : "não definido";
    $("aj-modo").textContent =
      s.modo_mic === "ambiente"
        ? "chamadas + conversas com a sua voz"
        : s.modo_mic === "sempre"
          ? "chamadas + tudo ao seu redor"
          : "só em chamadas";
    for (const r of document.querySelectorAll("input[name=modo]")) r.checked = r.value === s.modo_mic;
    $("aj-chamada").textContent = s.em_chamada ? `sim (${s.app_chamada ?? "app desconhecido"})` : "não";
    $("aj-fila").textContent = `${s.audio_na_fila} trecho(s) de áudio · ${s.tela_na_fila} registro(s) de tela`;
    $("aj-enviados").textContent = `${s.enviados} · descartados ${s.descartados}`;
    $("aj-autostart").checked = s.autostart;
    if (!$("cfg-servidor").value) $("cfg-servidor").value = s.servidor;
  } catch (e) {
    $("resumo").textContent = `erro: ${e}`;
  }
}

for (const b of document.querySelectorAll(".chave")) {
  b.addEventListener("click", async () => {
    const ligado = b.getAttribute("aria-pressed") !== "true";
    try {
      await invoke("alternar", { fonte: b.dataset.fonte, ligado });
    } catch (e) {
      $("aviso").hidden = false;
      $("aviso-texto").textContent = String(e);
    }
    atualizarSituacao();
  });
}

$("aj-autostart").addEventListener("change", (ev) =>
  invoke("alternar", { fonte: "autostart", ligado: ev.target.checked }).catch((e) => alert(e)).finally(atualizarSituacao),
);

$("form-config").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await invoke("configurar", { servidor: $("cfg-servidor").value || null, token: $("cfg-token").value || null });
    $("cfg-token").value = "";
    $("cfg-estado").textContent = "salvo";
  } catch (e) {
    $("cfg-estado").textContent = String(e);
  }
  atualizarSituacao();
});

// ---------------------------------------------------------------- microfone
const PADRAO = "";

async function carregarMicrofones() {
  const sel = $("mic-escolha");
  try {
    const lista = await invoke("microfones");
    const escolhido = situacaoAtual?.dispositivo_mic ?? PADRAO;
    const padrao = lista.find((m) => m.padrao);
    const opcoes = [el("option", { value: PADRAO }, `Padrão do Windows${padrao ? ` (${padrao.nome})` : ""}`)];
    for (const m of lista) opcoes.push(el("option", { value: m.id }, m.nome));
    if (escolhido && !lista.some((m) => m.id === escolhido)) {
      opcoes.push(el("option", { value: escolhido }, "escolhido (desconectado)"));
    }
    sel.replaceChildren(...opcoes);
    sel.value = escolhido;
  } catch (e) {
    sel.replaceChildren(el("option", { value: PADRAO }, `erro ao listar: ${e}`));
  }
}

$("mic-escolha").addEventListener("change", async (ev) => {
  try {
    await invoke("escolher_microfone", { id: ev.target.value || null });
    esperando("mic-aberto", "trocando de microfone…");
  } catch (e) {
    $("aviso").hidden = false;
    $("aviso-texto").textContent = String(e);
  }
  setTimeout(atualizarSituacao, 1200);
});
// escolheu com o mouse: solta o foco para a barra lateral poder recolher
$("mic-escolha").addEventListener("change", (ev) => {
  if (!ev.target.matches(":focus-visible")) ev.target.blur();
});
// lista atualizada ao abrir o seletor (microfone recém-conectado aparece)
$("mic-escolha").addEventListener("focus", carregarMicrofones);

async function medir() {
  try {
    const n = await invoke("nivel_mic");
    // escala perceptiva: a fala normal fica no meio da barra
    $("nivel").style.width = `${Math.min(100, Math.sqrt(n) * 140).toFixed(0)}%`;
  } catch {
    /* painel fechando */
  }
}

// ---------------------------------------------------------------- minha voz e conversas presenciais
const fmt = (n) => n.toFixed(2).replace(".", ",");

async function atualizarVoz() {
  try {
    const v = await invoke("voz_situacao");
    $("voz-estado").textContent = v.cadastrada
      ? `Voz cadastrada (${Math.round(v.segundos_de_fala)} s de fala, consistência ${fmt(v.consistencia)}, limiar ${fmt(v.limiar)}).`
      : "Sua voz ainda não foi cadastrada: grave 30 s abaixo para separar a sua fala da dos outros.";
    $("modo-ambiente").disabled = !v.cadastrada;
    $("voz-testar").disabled = !v.cadastrada;
    $("voz-apagar").disabled = !v.cadastrada;
    if (!v.cadastrada) $("voz-cadastro").open = true;
  } catch (e) {
    $("voz-estado").textContent = String(e);
  }
}

function contagem(segundos, prefixo, alvo = "voz-resultado") {
  let resta = segundos;
  $(alvo).textContent = `${prefixo}… ${resta} s`;
  const t = setInterval(() => {
    resta -= 1;
    $(alvo).textContent = `${prefixo}… ${resta} s`;
    if (resta <= 0) esperando(alvo, "processando…");
    if (resta <= 0) clearInterval(t);
  }, 1000);
  return () => clearInterval(t);
}

// enquanto grava, nenhum outro botão de voz funciona (o microfone é um só)
function travarVoz(sim) {
  for (const b of document.querySelectorAll(".cartao-voz button")) b.disabled = sim;
  if (!sim) atualizarVoz();
}

$("voz-gravar").addEventListener("click", async () => {
  travarVoz(true);
  const parar = contagem(30, "Gravando: leia o texto em voz alta");
  try {
    const v = await invoke("cadastrar_voz");
    $("voz-resultado").textContent =
      v.consistencia < 0.6
        ? `Cadastrado, mas a gravação ficou irregular (consistência ${fmt(v.consistencia)}). Vale regravar num lugar mais silencioso.`
        : `Pronto! Voz cadastrada (consistência ${fmt(v.consistencia)}). Use "Testar" para conferir.`;
  } catch (e) {
    $("voz-resultado").textContent = String(e);
  } finally {
    parar();
    travarVoz(false);
    atualizarVoz();
  }
});

$("voz-testar").addEventListener("click", async () => {
  travarVoz(true);
  const parar = contagem(6, "Fale qualquer coisa");
  try {
    $("voz-resultado").textContent = resultadoTeste(await invoke("testar_voz"));
  } catch (e) {
    $("voz-resultado").textContent = String(e);
  } finally {
    parar();
    travarVoz(false);
    atualizarVoz();
  }
});

$("voz-apagar").addEventListener("click", async () => {
  if (!confirm("Apagar o cadastro da sua voz? As conversas presenciais serão desligadas.")) return;
  try {
    await invoke("apagar_voz");
    $("voz-resultado").textContent = "Cadastro apagado.";
  } catch (e) {
    $("voz-resultado").textContent = String(e);
  }
  atualizarVoz();
  atualizarSituacao();
});

// mesmo texto para todo cadastro de voz
const TEXTO_LER = document.querySelector("#voz-cadastro .texto-ler").textContent;
$("texto-pessoa").textContent = TEXTO_LER;

/** Mensagem do teste "é a voz de X?" (X = você ou uma pessoa cadastrada). */
function resultadoTeste(r) {
  const eu = r.alvo === "Eu";
  const numeros = `semelhança ${fmt(r.semelhanca)}; limiar ${fmt(r.limiar)}`;
  if (r.quem === r.alvo) return eu ? `É você ✓ (${numeros})` : `É ${r.alvo} ✓ (${numeros})`;
  const parece = r.quem === "Eu" ? " Parece a sua voz." : r.quem !== "outra pessoa" ? ` Parece mais com ${r.quem}.` : "";
  return eu
    ? `Não reconheci como você (${numeros}).${parece} Se era você, regrave o cadastro com o mesmo microfone.`
    : `Não reconheci como ${r.alvo} (${numeros}).${parece} Se era ${r.alvo}, regrave o cadastro com o mesmo microfone.`;
}

// ---------------------------------------------------------------- vozes de outras pessoas
let pessoasAtuais = [];
const pessoasAbertas = new Set(); // blocos abertos continuam abertos depois de redesenhar

function blocoPessoa(p) {
  const estado = el(
    "p",
    { class: "discreto" },
    p.referencias > 1
      ? `Voz cadastrada ${p.referencias} vezes${p.ouvida_no_ambiente ? " (gravada e ouvida no ambiente)" : ""}: ${Math.round(p.segundos_de_fala)} s de fala.`
      : `Voz ${p.ouvida_no_ambiente ? "ouvida no ambiente e nomeada por você" : "cadastrada"} (${Math.round(p.segundos_de_fala)} s de fala, consistência ${fmt(p.consistencia)}, limiar ${fmt(p.limiar)}).`,
  );
  const resultado = el("p", { class: "discreto", "aria-live": "polite" });
  const alvoId = `res-${pessoasAtuais.indexOf(p)}`;
  resultado.id = alvoId;
  const bloco = el(
    "details",
    { class: "pessoa", ontoggle: (ev) => (ev.target.open ? pessoasAbertas.add(p.nome) : pessoasAbertas.delete(p.nome)) },
    el("summary", {}, p.nome),
    estado,
    el("p", { class: "discreto" }, `Para regravar, peça que ${p.nome} leia o texto abaixo em voz alta, perto do microfone escolhido no topo:`),
    el("blockquote", { class: "texto-ler" }, TEXTO_LER),
    el(
      "div",
      { class: "botoes" },
      el("button", { type: "button", onclick: () => gravarPessoa(p.nome, alvoId) }, `Regravar voz de ${p.nome}`),
      el("button", { type: "button", class: "secundario", onclick: () => testarPessoa(p.nome, alvoId) }, "Testar (6 s)"),
      el("button", { type: "button", class: "secundario", onclick: () => apagarPessoa(p.nome, alvoId) }, `Apagar voz de ${p.nome}`),
    ),
    resultado,
  );
  if (pessoasAbertas.has(p.nome)) bloco.open = true;
  return bloco;
}

function mostrarPessoas(lista) {
  pessoasAtuais = lista;
  $("pessoas-qtd").textContent = String(lista.length);
  $("pessoas-lista").replaceChildren(...lista.map(blocoPessoa));
  $("nomes-pessoas").replaceChildren(...lista.map((p) => el("option", { value: p.nome })));
  if (!lista.length) $("pessoa-nova").open = true;
}

async function carregarPessoas() {
  try {
    mostrarPessoas(await invoke("pessoas_voz"));
  } catch (e) {
    $("pessoa-resultado").textContent = String(e);
  }
}

/** Grava 30 s e salva (ou substitui) a voz de `nome`; a mensagem vai para o parágrafo `alvo`. */
async function gravarPessoa(nome, alvo) {
  travarVoz(true);
  const parar = contagem(30, `Gravando: ${nome} lê o texto em voz alta`, alvo);
  try {
    const lista = await invoke("cadastrar_pessoa", { nome });
    const p = lista.find((x) => x.nome.toLowerCase() === nome.replace(/\s+/g, " ").trim().toLowerCase());
    pessoasAbertas.add(p?.nome ?? nome);
    mostrarPessoas(lista);
    const msg =
      p && p.consistencia < 0.6
        ? `Cadastrado, mas a gravação ficou irregular (consistência ${fmt(p.consistencia)}). Vale regravar num lugar mais silencioso.`
        : `Pronto! Voz de ${p?.nome ?? nome} cadastrada (consistência ${fmt(p?.consistencia ?? 0)}). Use "Testar" para conferir.`;
    // depois de redesenhar, a mensagem vai para o bloco da pessoa
    const i = pessoasAtuais.findIndex((x) => x.nome === p?.nome);
    const destino = i >= 0 ? $(`res-${i}`) : $(alvo);
    if (destino) destino.textContent = msg;
    if (alvo === "pessoa-resultado") {
      $("pessoa-resultado").textContent = "";
      $("pessoa-nome").value = "";
      $("pessoa-nova").open = false;
    }
    return true;
  } catch (e) {
    $(alvo).textContent = String(e);
    return false;
  } finally {
    parar();
    travarVoz(false);
  }
}

async function testarPessoa(nome, alvo) {
  travarVoz(true);
  const parar = contagem(6, `Peça para ${nome} falar qualquer coisa`, alvo);
  try {
    $(alvo).textContent = resultadoTeste(await invoke("testar_voz", { nome }));
  } catch (e) {
    $(alvo).textContent = String(e);
  } finally {
    parar();
    travarVoz(false);
  }
}

async function apagarPessoa(nome, alvo) {
  if (!confirm(`Apagar a voz de ${nome}? As próximas falas dela vão aparecer como "outra pessoa".`)) return;
  try {
    pessoasAbertas.delete(nome);
    mostrarPessoas(await invoke("apagar_pessoa", { nome }));
    $("pessoa-resultado").textContent = `Voz de ${nome} apagada.`;
  } catch (e) {
    $(alvo).textContent = String(e);
  }
}

$("pessoa-gravar").addEventListener("click", () => {
  const nome = $("pessoa-nome").value.trim();
  if (!nome) {
    $("pessoa-resultado").textContent = "Digite o nome da pessoa antes de gravar.";
    $("pessoa-nome").focus();
    return;
  }
  gravarPessoa(nome, "pessoa-resultado");
});

// ---------------------------------------------------------------- vozes frequentes sem nome
let frequentesAssinatura = "";
let frequentesUrls = []; // blob: dos trechos (liberados ao redesenhar)
let ultimaQtdSugeridas = -1;

const minutos = (seg) => (seg < 90 ? `${Math.round(seg)} s` : `${Math.round(seg / 60)} min`);

function blocoFrequente(v, i) {
  const resultado = el("p", { class: "discreto", "aria-live": "polite" });
  const nome = el("input", { type: "text", maxlength: "60", list: "nomes-pessoas", placeholder: "ex.: Maria", autocomplete: "off" });
  const trechos = el("div", { class: "trechos" });
  for (let k = 0; k < v.amostras; k++) {
    const audio = el("audio", { controls: "", preload: "auto" });
    trechos.append(el("div", { class: "trecho" }, el("span", { class: "discreto" }, `Trecho ${k + 1}`), audio));
    invoke("amostra_voz", { id: v.id, indice: k })
      .then((bytes) => {
        // o WAV pode chegar como ArrayBuffer ou como lista de números, conforme a versão do Tauri
        const dados = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes);
        const url = URL.createObjectURL(new Blob([dados], { type: "audio/wav" }));
        frequentesUrls.push(url);
        audio.src = url;
      })
      .catch((e) => audio.replaceWith(el("span", { class: "discreto" }, String(e))));
  }
  const salvar = async () => {
    const n = nome.value.replace(/\s+/g, " ").trim();
    if (!n) {
      resultado.textContent = "Digite de quem é essa voz.";
      nome.focus();
      return;
    }
    travarVoz(true);
    esperando(resultado, "Salvando…");
    try {
      mostrarPessoas(await invoke("nomear_voz", { id: v.id, nome: n }));
      $("frequentes-resultado").textContent = `Pronto! Daqui para a frente essa voz aparece como ${n}. Para conferir, use "Testar" em ${n}, acima.`;
      await carregarFrequentes(true);
    } catch (e) {
      resultado.textContent = String(e);
    } finally {
      travarVoz(false);
      atualizarSituacao();
    }
  };
  nome.addEventListener("keydown", (ev) => ev.key === "Enter" && salvar());
  const descartar = async () => {
    if (!confirm("Descartar essa voz? Os trechos são apagados e ela não é mais sugerida (as falas continuam como \"outra pessoa\").")) return;
    try {
      mostrarFrequentes(await invoke("descartar_voz", { id: v.id }), true);
      $("frequentes-resultado").textContent = "Voz descartada e trechos apagados.";
    } catch (e) {
      resultado.textContent = String(e);
    }
    atualizarSituacao();
  };
  return el(
    "details",
    { class: "pessoa frequente", open: "" },
    el("summary", {}, `Voz sem nome nº ${i + 1} · ${minutos(v.segundos)} de fala`),
    el("p", { class: "discreto" }, `Falou em ${v.falas} conversa(s), de ${v.primeiro} a ${v.ultimo}. Ouça os trechos:`),
    trechos,
    el("label", { class: "campo" }, "De quem é essa voz? ", nome),
    el("p", { class: "discreto" }, "Se for alguém já cadastrado, escolha o mesmo nome: a voz entra como mais uma referência dessa pessoa."),
    el(
      "div",
      { class: "botoes" },
      el("button", { type: "button", onclick: salvar }, "Salvar com este nome"),
      el("button", { type: "button", class: "secundario", onclick: descartar }, "Não reconheço (descartar)"),
    ),
    resultado,
  );
}

/** Redesenha a lista, a não ser que nada mudou ou que você esteja digitando/ouvindo (força = sempre). */
function mostrarFrequentes(lista, forca = false) {
  $("frequentes-qtd").textContent = String(lista.length);
  const assinatura = lista.map((v) => `${v.id}:${v.amostras}`).join(",");
  const caixa = $("frequentes-lista");
  const ocupado = caixa.contains(document.activeElement) || [...caixa.querySelectorAll("audio")].some((a) => !a.paused);
  if (!forca && (assinatura === frequentesAssinatura || ocupado)) return;
  frequentesAssinatura = assinatura;
  for (const u of frequentesUrls) URL.revokeObjectURL(u);
  frequentesUrls = [];
  caixa.replaceChildren(...(lista.length ? lista.map(blocoFrequente) : [el("p", { class: "discreto" }, "nenhuma por enquanto")]));
}

async function carregarFrequentes(forca = false) {
  try {
    mostrarFrequentes(await invoke("vozes_sugeridas"), forca);
  } catch (e) {
    $("frequentes-resultado").textContent = String(e);
  }
}

function avisoVozes(n) {
  const b = $("aviso-vozes");
  b.hidden = n === 0;
  $("aviso-vozes-qtd").textContent = String(n);
  $("aviso-vozes-texto").textContent = n === 1 ? "1 voz frequente sem nome: ouvir e dar nome" : `${n} vozes frequentes sem nome: ouvir e dar nome`;
  if (n !== ultimaQtdSugeridas) {
    ultimaQtdSugeridas = n;
    carregarFrequentes();
  }
}

$("aviso-vozes").addEventListener("click", () => {
  document.querySelector("[role=tab][data-aba=ajustes]").click();
  carregarFrequentes();
  $("frequentes-titulo").scrollIntoView({ behavior: "smooth", block: "start" });
});

for (const radio of document.querySelectorAll("input[name=modo]")) {
  radio.addEventListener("change", async (ev) => {
    const modo = ev.target.value;
    try {
      if (modo === "so_em_chamada") await invoke("alternar", { fonte: "tudo", ligado: false });
      else await invoke("alternar", { fonte: modo === "ambiente" ? "ambiente" : "tudo", ligado: true });
    } catch (e) {
      $("voz-resultado").textContent = String(e);
    }
    atualizarSituacao();
  });
}

// ---------------------------------------------------------------- abas
// a pílula de destaque desliza até a aba escolhida
function moverIndicador() {
  const a = document.querySelector("[role=tab][aria-selected=true]");
  if (!a) return;
  const ind = $("abas-indicador");
  ind.style.width = `${a.offsetWidth}px`;
  ind.style.height = `${a.offsetHeight}px`;
  ind.style.transform = `translate(${a.offsetLeft}px, ${a.offsetTop}px)`; // abas em linha ou em coluna (tela larga)
}
moverIndicador();
document.fonts.ready.then(moverIndicador);
window.addEventListener("resize", moverIndicador);
window.addEventListener("focus", moverIndicador); // o painel abre escondido: mede de novo quando aparece

for (const aba of document.querySelectorAll("[role=tab]")) {
  aba.addEventListener("click", () => {
    for (const a of document.querySelectorAll("[role=tab]")) a.setAttribute("aria-selected", String(a === aba));
    moverIndicador();
    for (const s of document.querySelectorAll(".aba")) s.hidden = s.id !== `aba-${aba.dataset.aba}`;
    if (aba.dataset.aba === "hoje") carregarHoje(true);
    if (aba.dataset.aba === "painel") carregarPainel(!!painelDados);
    if (aba.dataset.aba === "agenda") abrirAgenda();
    if (aba.dataset.aba === "perguntar") $("pergunta").focus();
  });
}

// ---------------------------------------------------------------- Hoje
const ROTULO_RETENCAO = { pendente: "aguardando o portão", resumo: "resumo", integral: "integral" };

let assinaturaHoje = "";
let carregandoHoje = false;

// silencioso = atualização automática: não limpa a lista nem mostra "carregando…",
// e só redesenha se algo mudou (sem piscar e sem perder a rolagem)
async function carregarHoje(silencioso = false) {
  if (carregandoHoje) return;
  carregandoHoje = true;
  const dia = $("dia").value || hojeLocal();
  if (!silencioso) {
    esperando("hoje-estado", "carregando…");
    $("episodios").replaceChildren();
    assinaturaHoje = "";
  }
  try {
    const r = await invoke("hoje", { dia });
    const assinatura = dia + JSON.stringify(r.episodios);
    const agora = new Date().toLocaleTimeString("pt-BR");
    if (assinatura === assinaturaHoje) {
      if (r.episodios.length) $("hoje-estado").textContent = resumoHoje(r.episodios.length, agora);
      return;
    }
    assinaturaHoje = assinatura;
    if (!r.episodios.length) {
      $("episodios").replaceChildren();
      $("hoje-estado").textContent = "Nada registrado neste dia.";
      return;
    }
    $("hoje-estado").textContent = resumoHoje(r.episodios.length, agora);
    const itens = [];
    for (const e of r.episodios) {
      const chips = el("div", { class: "chips" });
      if (e.categoria) chips.append(el("span", { class: "chip forte" }, e.categoria));
      for (const p of e.participantes ?? []) chips.append(el("span", { class: "chip" }, p));
      for (const a of e.assuntos ?? []) chips.append(el("span", { class: "chip" }, a));
      if (e.retencao && ROTULO_RETENCAO[e.retencao]) chips.append(el("span", { class: "chip" }, ROTULO_RETENCAO[e.retencao]));
      itens.push(
        el(
          "li",
          { class: "episodio" },
          el(
            "div",
            { class: "topo" },
            el("span", { class: "app" }, e.app ?? "—"),
            el("span", { class: "hora" }, `${hora(e.ts_inicio)}–${hora(e.ts_fim)}`),
          ),
          el(
            "button",
            { type: "button", class: "ouvir secundario", title: "ouvir a gravação deste episódio", onclick: () => abrirGravacao(new Date(e.ts_inicio), new Date(e.ts_fim)) },
            "▶ Ouvir",
          ),
          e.titulo ? el("div", { class: "titulo" }, e.titulo) : null,
          chips.childElementCount ? chips : null,
        ),
      );
    }
    // os itens entram com um fade só na carga pedida, não na atualização automática
    $("episodios").classList.toggle("entrar", !silencioso);
    $("episodios").replaceChildren(...itens);
  } catch (e) {
    if (!silencioso) $("hoje-estado").textContent = String(e);
  } finally {
    carregandoHoje = false;
  }
}

function resumoHoje(n, agora) {
  const auto = ($("dia").value || hojeLocal()) === hojeLocal() ? ` · atualizado às ${agora}` : "";
  return `${n} episódio(s), do mais importante para o menos${auto}.`;
}

// tempo real: com o painel aberto na aba Hoje (e olhando o dia de hoje), atualiza a cada 10 s
const hojeVisivel = () =>
  document.visibilityState === "visible" && !$("aba-hoje").hidden && ($("dia").value || hojeLocal()) === hojeLocal();
setInterval(() => {
  if (hojeVisivel()) carregarHoje(true);
}, 10000);
document.addEventListener("visibilitychange", () => {
  if (hojeVisivel()) carregarHoje(true);
});
window.addEventListener("focus", () => {
  if (hojeVisivel()) carregarHoje(true);
});

$("dia").value = hojeLocal();
$("dia").addEventListener("change", () => carregarHoje());
$("recarregar").addEventListener("click", () => carregarHoje());

// ---------------------------------------------------------------- Gravações (ouvir um período)
let gravacaoAtual = null; // { de, ate, rotulo }
let gravacaoUrls = []; // blob: dos blocos carregados (liberados ao trocar de período)

const hms = (iso) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const duracaoTxt = (s) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);

/** Baixa o áudio de um bloco (uma hora) e põe no player; devolve o player pronto. */
async function carregarBloco(caixa) {
  const audio = caixa.querySelector("audio");
  if (audio.src) return audio;
  if (caixa._carregando) return caixa._carregando;
  const estado = caixa.querySelector(".bloco-estado");
  esperando(estado, "carregando o áudio…");
  caixa._carregando = (async () => {
    const q = `de=${encodeURIComponent(caixa.dataset.de)}&ate=${encodeURIComponent(caixa.dataset.ate)}`;
    const r = await fetch(`http://gravacao.localhost/periodo?${q}`);
    if (!r.ok) throw new Error(await r.text());
    const url = URL.createObjectURL(await r.blob());
    gravacaoUrls.push(url);
    audio.src = url;
    await new Promise((ok) => audio.addEventListener("loadedmetadata", ok, { once: true }));
    estado.textContent = "";
    return audio;
  })();
  try {
    return await caixa._carregando;
  } catch (e) {
    estado.textContent = `não consegui carregar: ${e.message ?? e}`;
    caixa._carregando = null;
    throw e;
  }
}

async function tocarEm(bloco, segundos) {
  const caixa = document.querySelector(`#gravacao-blocos .bloco[data-k="${bloco}"]`);
  if (!caixa) return;
  const audio = await carregarBloco(caixa);
  for (const a of document.querySelectorAll("#gravacao-blocos audio")) if (a !== audio) a.pause();
  audio.currentTime = Math.max(0, segundos - 0.3);
  audio.play();
  caixa.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function mostrarGravacao(pedido) {
  gravacaoAtual = pedido;
  for (const u of gravacaoUrls) URL.revokeObjectURL(u);
  gravacaoUrls = [];
  $("resposta").hidden = true;
  $("gravacao").hidden = false;
  $("gravacao-titulo").textContent = `Gravação de ${pedido.rotulo}`;
  esperando("gravacao-estado", "procurando o áudio…");
  $("gravacao-blocos").replaceChildren();
  $("gravacao-falas").replaceChildren();
  $("gravacao-acoes").hidden = true;
  let r;
  try {
    r = await invoke("gravacao", { de: pedido.de.toISOString(), ate: pedido.ate.toISOString() });
  } catch (e) {
    $("gravacao-estado").textContent = String(e);
    return;
  }
  if (gravacaoAtual !== pedido) return; // outro pedido chegou no meio

  const total = r.blocos.reduce((s, b) => s + b.segundos, 0);
  const nTrechos = r.trechos.length;
  if (r.blocos.length) {
    $("gravacao-estado").textContent =
      `${nTrechos} trecho(s), ${duracaoTxt(total)} de áudio (silêncios longos encurtados para 1 s). Clique numa frase para ouvir daquele ponto.`;
    $("gravacao-acoes").hidden = false;
  } else {
    const desde = r.audio_desde
      ? `O áudio guardado começa em ${new Date(r.audio_desde).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`
      : "Ainda não há áudio guardado";
    $("gravacao-estado").textContent = `Não há áudio guardado nesse período. ${desde}: antes disso o áudio era apagado depois de transcrito, e cada trecho fica guardado por 7 dias.${r.falas.length ? " Abaixo está o texto do que foi dito." : ""}`;
  }

  // um player por hora
  r.blocos.forEach((b, k) => {
    const audio = el("audio", { controls: "", preload: "none" });
    const caixa = el(
      "div",
      { class: "bloco", "data-k": String(k), "data-de": b.de, "data-ate": b.ate },
      el("div", { class: "bloco-topo" }, el("strong", {}, `${hora(b.de)}–${hora(b.ate)}`), el("span", { class: "discreto" }, ` · ${b.trechos} trecho(s) · ${duracaoTxt(b.segundos)}`)),
      audio,
      el("p", { class: "discreto bloco-estado" }),
    );
    // o player só baixa o áudio quando você aperta play (uma hora pode ter dezenas de MB)
    audio.addEventListener("play", () => carregarBloco(caixa).catch(() => {}), { once: true });
    $("gravacao-blocos").append(caixa);
  });
  // a primeira hora já vem carregada
  const primeiro = document.querySelector("#gravacao-blocos .bloco");
  if (primeiro) carregarBloco(primeiro).catch(() => {});

  // o texto, ligado ao áudio pelo trecho de origem
  const porId = new Map(r.trechos.map((t) => [t.id, t]));
  const itens = r.falas.map((f) => {
    const t = f.trecho ? porId.get(f.trecho) : null;
    const quem = f.falante ?? (f.canal === "mic" ? "Eu" : "os outros");
    const linha = el(
      "li",
      { class: t ? "fala com-audio" : "fala sem-audio", title: t ? "ouvir daqui" : "sem áudio guardado" },
      el("span", { class: "fala-hora" }, hms(f.ts_inicio)),
      el("span", { class: "fala-quem" }, quem),
      el("span", { class: "fala-texto" }, f.texto),
    );
    if (t) {
      const pos = t.pos + (new Date(f.ts_inicio) - new Date(t.inicio)) / 1000;
      linha.addEventListener("click", () => tocarEm(t.bloco, pos));
    }
    return linha;
  });
  $("gravacao-falas").replaceChildren(...itens);
  $("gravacao-texto-titulo").hidden = !itens.length;
  if (r.erro_texto) $("gravacao-falas").append(el("li", { class: "discreto" }, `Texto indisponível: ${r.erro_texto}`));
}

$("gravacao-salvar").addEventListener("click", async () => {
  if (!gravacaoAtual) return;
  esperando("gravacao-acao-estado", "salvando…");
  try {
    const caminho = await invoke("salvar_gravacao", { de: gravacaoAtual.de.toISOString(), ate: gravacaoAtual.ate.toISOString() });
    $("gravacao-acao-estado").textContent = `Salvo em ${caminho}`;
  } catch (e) {
    $("gravacao-acao-estado").textContent = String(e);
  }
});

$("gravacao-apagar").addEventListener("click", async () => {
  if (!gravacaoAtual) return;
  if (!confirm(`Apagar o áudio de ${gravacaoAtual.rotulo}? O texto transcrito continua; só o som é apagado, sem volta.`)) return;
  try {
    const n = await invoke("apagar_gravacao", { de: gravacaoAtual.de.toISOString(), ate: gravacaoAtual.ate.toISOString() });
    await mostrarGravacao(gravacaoAtual);
    $("gravacao-acao-estado").textContent = `${n} trecho(s) de áudio apagados.`;
  } catch (e) {
    $("gravacao-acao-estado").textContent = String(e);
  }
});

$("gravacao-fechar").addEventListener("click", () => {
  for (const a of document.querySelectorAll("#gravacao-blocos audio")) a.pause();
  $("gravacao").hidden = true;
  gravacaoAtual = null;
});

/** Abre a gravação de um período a partir de outro lugar (ex.: "Ouvir" num episódio da aba Hoje). */
function abrirGravacao(de, ate) {
  const pedido = { de, ate, rotulo: rotuloPeriodo(de, ate) };
  document.querySelector("[role=tab][data-aba=perguntar]").click();
  $("pergunta").value = `gravação de ${pedido.rotulo}`;
  mostrarGravacao(pedido);
}

// ---------------------------------------------------------------- Perguntar
const CITACAO = /\[seg:([\w-]+)[^\]]*\]/g;

function abrirFonte(id, lista = $("fontes")) {
  const item = lista.querySelector(`.fonte[data-id="${CSS.escape(id)}"]`);
  if (!item) return;
  const d = item.querySelector("details");
  d.open = true;
  item.classList.add("destaque");
  item.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => item.classList.remove("destaque"), 1500);
}

function textoComCitacoes(texto, p = $("resposta-texto"), lista = $("fontes")) {
  p.replaceChildren();
  let ultimo = 0;
  for (const m of texto.matchAll(CITACAO)) {
    p.append(texto.slice(ultimo, m.index));
    const id = m[1];
    // o id fica só por dentro (para abrir a fonte); na tela vai dia, hora, app e quem falou
    const rotulo = m[0].slice(1, -1).replace(/^seg:[\w-]+\s*/, "").trim() || "fonte";
    p.append(el("button", { class: "citacao", type: "button", title: "ver a fonte", onclick: () => abrirFonte(id, lista) }, rotulo));
    ultimo = m.index + m[0].length;
  }
  p.append(texto.slice(ultimo));
}

function fonte(ev) {
  const corpo = el("div", { class: "corpo" }, ev.texto ?? "");
  const det = el(
    "details",
    {},
    el("summary", {}, [ev.dia, ev.hora, ev.app, ev.falante].filter(Boolean).join(" · ")),
    corpo,
  );
  let carregado = false;
  det.addEventListener("toggle", async () => {
    if (!det.open || carregado) return;
    carregado = true; // abrir uma fonte conta como "aberta" no uso da memória
    try {
      const s = await invoke("segmento", { id: ev.id });
      corpo.textContent = [s.titulo, s.url, s.texto].filter(Boolean).join("\n\n");
    } catch {
      /* fica o trecho que já veio na resposta */
    }
  });
  return el("li", { class: "fonte", "data-id": ev.id }, det);
}

$("form-pergunta").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const pergunta = $("pergunta").value.trim();
  if (pergunta.length < 3) return;
  // "gravação de 18/12 das 15 às 16h": mostra o áudio do período em vez de perguntar ao cérebro
  const pedido = pedidoDeGravacao(pergunta);
  if (pedido) {
    $("pergunta-estado").textContent = "";
    mostrarGravacao(pedido);
    return;
  }
  $("gravacao").hidden = true;
  $("enviar").disabled = true;
  esperando("pergunta-estado", PEDIDO_RESUMO.test(pergunta.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase())
    ? "o supervisor está lendo o período e montando o resumo… (pode levar 1 a 2 minutos)"
    : "procurando na memória…");
  $("resposta").hidden = true;
  try {
    const r = await invoke("perguntar", { pergunta });
    textoComCitacoes(r.resposta);
    $("resposta-meta").textContent = `buscou por: ${r.buscou_por} · ${(r.ms / 1000).toFixed(1)} s · US$ ${r.usd.toFixed(4)}`;
    const citadas = new Set(r.citacoes);
    const lista = r.evidencias.filter((e) => citadas.has(e.id));
    $("fontes").replaceChildren(...(lista.length ? lista : r.evidencias).map(fonte));
    $("resposta").hidden = false;
    $("pergunta-estado").textContent = "";
  } catch (e) {
    $("pergunta-estado").textContent = String(e);
  } finally {
    $("enviar").disabled = false;
  }
});

// mesmo critério do cérebro (supervisor.ts): só muda a mensagem de espera
const PEDIDO_RESUMO = /\b(resumo|resumao|resuma|resumir|resume|sintese|sintetiza|sintetize|balanco|retrospectiva|panorama)\b|\bcomo (foi|esta sendo|ta sendo) (o |a )?(meu |minha )?(dia|semana|mes|manha|tarde|noite)\b/;

$("resumo-dia").addEventListener("click", () => {
  const dia = $("dia").value || hojeLocal();
  document.querySelector("[role=tab][data-aba=perguntar]").click();
  $("pergunta").value = `resumo do dia ${dia.slice(8, 10)}/${dia.slice(5, 7)}/${dia.slice(0, 4)}`;
  $("form-pergunta").requestSubmit();
});

$("pergunta").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) $("form-pergunta").requestSubmit();
});

// ---------------------------------------------------------------- painel (dashboard)
// Números do dia ou da semana: quem falou (% do tempo de fala), fala ao longo do período, apps na tela e assuntos.
// Tudo vem somado do cérebro (GET /painel); aqui só desenha. Texto sempre como textContent.
let painelPeriodo = "dia";
let painelDados = null;
let vozesSemNome = 0; // vozes frequentes sem nome agora (vem da situação)
const NOME_FALANTE = { Eu: "Você", "outra pessoa": "Vozes desconhecidas", "os outros": "Outros na chamada" };
const SEM_NOME = new Set(["outra pessoa", "os outros"]);
const SEMANA_CURTA = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

const somarDias = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("sv-SE");
};
const diaCurto = (iso) => `${SEMANA_CURTA[new Date(`${iso}T12:00:00`).getDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
function durTxt(s) {
  s = Math.round(s);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${String(m).padStart(2, "0")} min` : `${h} h`;
}
const pct = (f) => (f >= 0.1 ? `${Math.round(f * 100)}%` : f > 0 ? `${(f * 100).toFixed(1).replace(".", ",")}%` : "0%");

function periodoPainel() {
  const data = $("painel-data").value || hojeLocal();
  if (painelPeriodo === "dia") return { de: data, ate: data };
  const seg = somarDias(data, -((new Date(`${data}T12:00:00`).getDay() + 6) % 7)); // semana de segunda a domingo
  return { de: seg, ate: somarDias(seg, 6) };
}

function linhaRanking(nome, rotulo, fracao, neutro, dica) {
  return el(
    "li",
    { class: neutro ? "linha-ranking neutro" : "linha-ranking", title: dica ?? `${nome}: ${rotulo}` },
    el("span", { class: "rk-nome" }, nome),
    el("span", { class: "rk-valor" }, rotulo),
    el("span", { class: "rk-trilho" }, el("span", { class: "rk-barra", style: `width:${Math.max(fracao * 100, fracao > 0 ? 1.5 : 0).toFixed(1)}%` })),
  );
}
const vazio = (txt) => el("li", { class: "discreto" }, txt);

// colunas em SVG: uma cor só (magnitude), topo arredondado, grade discreta, dica ao passar o mouse
const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs = {}) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}
function passoBonito(bruto) {
  for (const p of [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 300, 600]) if (p >= bruto) return p;
  return Math.ceil(bruto / 600) * 600;
}
function colunaPath(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
function desenharSerie() {
  const alvo = $("graf-serie");
  if (!painelDados) return;
  const { serie, unidade } = painelDados;
  const W = Math.max(alvo.clientWidth || 0, 260);
  const H = 190;
  const m = { t: 10, r: 6, b: 24, l: 40 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const maxMin = Math.max(...serie.map((p) => p.segundos / 60), 1);
  const passo = passoBonito(maxMin / 3);
  const topo = Math.ceil(maxMin / passo) * passo;
  const y = (min) => m.t + ih - (min / topo) * ih;
  const g = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "minutos de fala por " + unidade });
  for (let v = 0; v <= topo + 1e-9; v += passo) {
    g.append(svg("line", { class: v === 0 ? "eixo" : "grade", x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }));
    const t = svg("text", { class: "eixo-rotulo", x: m.l - 6, y: y(v) + 4, "text-anchor": "end" });
    t.textContent = v >= 60 && v % 60 === 0 ? `${v / 60} h` : `${v}`;
    g.append(t);
  }
  const faixa = iw / serie.length;
  const larg = Math.max(faixa - 2, 2); // 2 px de respiro entre as colunas
  const cada = unidade === "hora" ? 3 : 1;
  serie.forEach((p, i) => {
    const x = m.l + i * faixa + (faixa - larg) / 2;
    const min = p.segundos / 60;
    const col = min > 0 ? svg("path", { class: "coluna", d: colunaPath(x, y(min), larg, y(0) - y(min), 4) }) : null;
    if (col) g.append(col);
    if (i % cada === 0) {
      const t = svg("text", { class: "eixo-rotulo", x: m.l + i * faixa + faixa / 2, y: H - 6, "text-anchor": "middle" });
      // pouco espaço (painel estreito): só o dia da semana
      t.textContent = unidade === "hora" ? `${p.rotulo}h` : faixa < 66 ? SEMANA_CURTA[new Date(`${p.rotulo}T12:00:00`).getDay()] : diaCurto(p.rotulo);
      g.append(t);
    }
    // alvo do mouse: a faixa inteira (maior que a coluna)
    const alvoMouse = svg("rect", { class: "alvo", x: m.l + i * faixa, y: m.t, width: faixa, height: ih });
    const quando = unidade === "hora" ? `${p.rotulo}h às ${String(Number(p.rotulo) + 1).padStart(2, "0")}h` : diaCurto(p.rotulo);
    alvoMouse.addEventListener("mousemove", (ev) => mostrarDica(ev, quando, p.segundos ? `${durTxt(p.segundos)} de fala` : "sem fala"));
    alvoMouse.addEventListener("mouseenter", () => col?.classList.add("ativa"));
    alvoMouse.addEventListener("mouseleave", () => {
      col?.classList.remove("ativa");
      $("painel-tooltip").hidden = true;
    });
    g.append(alvoMouse);
  });
  alvo.replaceChildren(g);
  // a mesma série como tabela (acessível e para conferir os números)
  $("tab-serie").replaceChildren(
    el("thead", {}, el("tr", {}, el("th", {}, unidade === "hora" ? "Hora" : "Dia"), el("th", {}, "Fala"))),
    el("tbody", {}, ...serie.map((p) => el("tr", {}, el("td", {}, unidade === "hora" ? `${p.rotulo}h` : diaCurto(p.rotulo)), el("td", {}, p.segundos ? durTxt(p.segundos) : "—")))),
  );
}
function mostrarDica(ev, titulo, valor) {
  const d = $("painel-tooltip");
  d.replaceChildren(el("strong", {}, titulo), el("span", {}, valor));
  d.hidden = false;
  const x = Math.min(ev.clientX + 14, window.innerWidth - d.offsetWidth - 8);
  d.style.left = `${x}px`;
  d.style.top = `${Math.max(ev.clientY - d.offsetHeight - 10, 8)}px`;
}

function mostrarPainel(r) {
  painelDados = r;
  const total = r.falantes.reduce((a, f) => a + f.segundos, 0);
  const vazioTudo = !total && !r.apps.length && !r.conversas.total;
  $("painel-conteudo").hidden = vazioTudo;
  if (vazioTudo) {
    $("painel-estado").textContent = "Nada registrado neste período.";
    return;
  }
  const semana = r.unidade === "dia";

  // números principais
  $("kpi-fala").textContent = durTxt(total);
  const pico = r.serie.reduce((a, p) => (p.segundos > a.segundos ? p : a), r.serie[0]);
  const diasComFala = r.serie.filter((p) => p.segundos > 0).length;
  $("kpi-fala-sub").textContent = !total
    ? "nenhuma fala gravada"
    : semana
      ? `média de ${durTxt(total / Math.max(diasComFala, 1))} por dia gravado · mais em ${diaCurto(pico.rotulo)}`
      : `pico entre ${pico.rotulo}h e ${String(Number(pico.rotulo) + 1).padStart(2, "0")}h`;
  $("kpi-conversas").textContent = String(r.conversas.total);
  $("kpi-conversas-sub").textContent = `${r.conversas.presenciais} presenciais · ${durTxt(r.conversas.segundos)} no total`;
  const conhecidas = r.falantes.filter((f) => !SEM_NOME.has(f.nome));
  $("kpi-pessoas").textContent = String(conhecidas.length);
  $("kpi-pessoas-sub").textContent = conhecidas.length ? conhecidas.slice(0, 3).map((f) => NOME_FALANTE[f.nome] ?? f.nome).join(", ") + (conhecidas.length > 3 ? "…" : "") : "nenhuma voz cadastrada falou";
  const desc = r.falantes.find((f) => f.nome === "outra pessoa")?.segundos ?? 0;
  $("kpi-desconhecidas").textContent = total ? pct(desc / total) : "—";
  $("kpi-desconhecidas-sub").textContent = `${durTxt(desc)} de fala` + (vozesSemNome ? ` · ${vozesSemNome} voz(es) frequente(s) para nomear` : "");

  // quem mais falou: a barra é a fatia do tempo total (as barras somam 100%)
  $("graf-falantes").replaceChildren(
    ...(r.falantes.length
      ? r.falantes.map((f) => {
          const nome = NOME_FALANTE[f.nome] ?? f.nome;
          const fr = f.segundos / total;
          return linhaRanking(nome, `${pct(fr)} · ${durTxt(f.segundos)}`, fr, SEM_NOME.has(f.nome));
        })
      : [vazio("ninguém falou neste período")]),
  );

  $("graf-serie-titulo").textContent = semana ? "Fala ao longo da semana" : "Fala ao longo do dia";
  desenharSerie();

  const maxApp = Math.max(...r.apps.map((a) => a.minutos), 1);
  $("graf-apps").replaceChildren(
    ...(r.apps.length ? r.apps.map((a) => linhaRanking(a.app, durTxt(a.minutos * 60), a.minutos / maxApp)) : [vazio("nada na tela neste período")]),
  );
  const maxAss = Math.max(...r.assuntos.map((a) => a.vezes), 1);
  $("graf-assuntos").replaceChildren(
    ...(r.assuntos.length ? r.assuntos.map((a) => linhaRanking(a.assunto, String(a.vezes), a.vezes / maxAss, false, `${a.assunto}: ${a.vezes} conversa(s)`)) : [vazio("sem assuntos neste período")]),
  );
  $("painel-estado").textContent = `atualizado às ${new Date().toLocaleTimeString("pt-BR")}`;
}

async function carregarPainel(silencioso = false) {
  const { de, ate } = periodoPainel();
  $("painel-periodo").textContent = de === ate
    ? new Date(`${de}T12:00:00`).toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" })
    : `semana de ${diaCurto(de)} a ${diaCurto(ate)}`;
  if (!silencioso) esperando("painel-estado", "somando os números…");
  try {
    mostrarPainel(await invoke("painel", { de, ate }));
  } catch (e) {
    if (!silencioso) $("painel-estado").textContent = String(e);
  }
}

for (const b of document.querySelectorAll("[data-periodo]")) {
  b.addEventListener("click", () => {
    painelPeriodo = b.dataset.periodo;
    for (const o of document.querySelectorAll("[data-periodo]")) o.setAttribute("aria-checked", String(o === b));
    carregarPainel();
  });
}
$("painel-data").value = hojeLocal();
$("painel-data").addEventListener("change", () => carregarPainel());
let redesenho = 0;
window.addEventListener("resize", () => {
  clearTimeout(redesenho);
  redesenho = setTimeout(() => !$("aba-painel").hidden && desenharSerie(), 120);
});
// com a aba Painel aberta e o período incluindo hoje, atualiza a cada minuto
setInterval(() => {
  const { de, ate } = periodoPainel();
  const h = hojeLocal();
  if (document.visibilityState === "visible" && !$("aba-painel").hidden && de <= h && h <= ate) carregarPainel(true);
}, 60000);

// ---------------------------------------------------------------- agenda
// Calendário do mês: a cor do dia mostra quanto se falou; ✦ marca os dias com resumo pronto.
// Clicar num dia mostra o resumo guardado (na hora, sem custo). Sem resumo, só o botão gera (supervisor, pago).
const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
let diaEscolhido = hojeLocal();
let pedidoDia = 0; // descarta respostas de um dia que já não está selecionado

function mesVizinho(mes, n) {
  const d = new Date(`${mes}-15T12:00:00`);
  d.setMonth(d.getMonth() + n);
  return d.toLocaleDateString("sv-SE").slice(0, 7);
}

/** Desenho em linha (setas, ícone do campo de data). */
function icone(caminho, tamanho = 16) {
  const s = svg("svg", { width: tamanho, height: tamanho, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  s.append(svg("path", { d: caminho }));
  return s;
}

/**
 * O calendário do app, um só para a Agenda e para os campos de data (Hoje e Painel).
 * escolhido(): dia marcado agora · aoEscolher(dia): clique num dia · aoFalhar(erro): não deu para ler o mês
 */
function criarCalendario(raiz, { escolhido, aoEscolher, aoFalhar = () => {} }) {
  let mes = escolhido().slice(0, 7);
  let dias = new Map(); // dia → { episodios, fala, resumo }
  const ant = el("button", { type: "button", class: "cal-seta", "aria-label": "mês anterior", title: "mês anterior", onclick: () => mostrar(mesVizinho(mes, -1)) }, icone("m15 18-6-6 6-6"));
  const prox = el("button", { type: "button", class: "cal-seta", "aria-label": "próximo mês", title: "próximo mês", onclick: () => mostrar(mesVizinho(mes, 1)) }, icone("m9 18 6-6-6-6"));
  const titulo = el("strong", { class: "cal-mes", "aria-live": "polite" });
  const grade = el("div", { class: "cal-dias" });
  raiz.classList.add("calendario");
  raiz.replaceChildren(
    el("div", { class: "cal-topo" }, ant, titulo, prox),
    el("div", { class: "cal-semana", "aria-hidden": "true" }, ...["seg", "ter", "qua", "qui", "sex", "sáb", "dom"].map((d) => el("span", {}, d))),
    grade,
    el("button", { type: "button", class: "secundario cal-hoje", onclick: () => irPara(hojeLocal()) }, "Ir para hoje"),
    el(
      "p",
      { class: "discreto cal-legenda" },
      el("span", { class: "leg-escala", "aria-hidden": "true" }, ...["n1", "n2", "n3", "n4"].map((c) => el("i", { class: c }))),
      "menos → mais fala",
      el("span", { class: "leg-resumo" }, "✦ resumo pronto"),
    ),
  );

  const focar = (dia) => grade.querySelector(`[data-dia="${dia}"]`)?.focus();

  function desenhar() {
    const [ano, m] = mes.split("-").map(Number);
    const hoje = hojeLocal();
    titulo.textContent = `${MESES[m - 1]} de ${ano}`;
    prox.disabled = mes >= hoje.slice(0, 7);
    const vazios = (new Date(ano, m - 1, 1).getDay() + 6) % 7; // semana começa na segunda
    const total = new Date(ano, m, 0).getDate();
    const maxFala = Math.max(...[...dias.values()].map((d) => d.fala), 1);
    const marcado = escolhido();
    const focado = grade.contains(document.activeElement) ? document.activeElement.dataset.dia : null; // redesenhar não pode perder o foco do teclado
    const celulas = [];
    const celula = (dia, classes, dica, resumo) =>
      el(
        "button",
        {
          type: "button", class: ["cal-dia", ...classes].filter(Boolean).join(" "), "data-dia": dia, title: dica, "aria-label": dica,
          "aria-pressed": String(dia === marcado), ...(dia > hoje ? { disabled: "" } : {}), onclick: () => irPara(dia),
        },
        el("span", { class: "cal-num" }, String(Number(dia.slice(8)))),
        resumo ? el("span", { class: "cal-resumo", "aria-hidden": "true" }, "✦") : null,
      );
    const curto = (dia) => `${dia.slice(8)}/${dia.slice(5, 7)}`;
    // dias dos meses vizinhos completam as semanas, apagados; clicar leva ao mês deles
    const deFora = (dia) => celula(dia, ["de-fora"], `ir para ${curto(dia)}`);
    for (let i = vazios; i > 0; i--) celulas.push(deFora(somarDias(`${mes}-01`, -i)));
    for (let n = 1; n <= total; n++) {
      const dia = `${mes}-${String(n).padStart(2, "0")}`;
      const info = dias.get(dia);
      // 4 níveis de uma cor só (verde-água claro → escuro) pela fala do dia, relativa ao dia de mais fala do mês
      const nivel = info?.fala ? Math.min(4, Math.max(1, Math.ceil((info.fala / maxFala) * 4))) : 0;
      const dica = info
        ? `${curto(dia)} · ${info.episodios} conversa(s) · ${durTxt(info.fala)} de fala${info.resumo ? " · resumo pronto" : ""}`
        : `${curto(dia)} · nada registrado`;
      celulas.push(celula(dia, [nivel && `n${nivel}`, dia === hoje && "hoje", dia === marcado && "escolhido"], dica, info?.resumo));
    }
    const ultimo = `${mes}-${String(total).padStart(2, "0")}`;
    for (let i = 1; celulas.length % 7; i++) celulas.push(deFora(somarDias(ultimo, i)));
    grade.replaceChildren(...celulas);
    if (focado) focar(focado);
  }

  async function mostrar(novo = mes) {
    if (novo !== mes) dias = new Map();
    mes = novo;
    desenhar(); // o mês aparece na hora; as cores chegam em seguida
    try {
      const r = await invoke("agenda", { mes: novo });
      if (novo !== mes) return;
      dias = new Map(r.dias.map((d) => [d.dia, d]));
      desenhar();
    } catch (e) {
      if (novo === mes) aoFalhar(e);
    }
  }

  async function irPara(dia) {
    if (dia.slice(0, 7) !== mes) {
      await mostrar(dia.slice(0, 7));
      if (dia.slice(0, 7) !== mes) return; // trocou de mês enquanto carregava
    }
    aoEscolher(dia);
  }

  // setas do teclado andam pelos dias (Enter escolhe)
  grade.addEventListener("keydown", (ev) => {
    const passo = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[ev.key];
    const atual = ev.target.closest(".cal-dia")?.dataset.dia;
    if (!passo || !atual) return;
    ev.preventDefault();
    const dia = somarDias(atual, passo);
    if (dia > hojeLocal()) return;
    if (dia.slice(0, 7) !== mes) mostrar(dia.slice(0, 7));
    focar(dia);
  });

  return { mostrar, desenhar, focar, info: (dia) => dias.get(dia) };
}

/** Campo de data: troca o calendário do Windows pelo do app. O valor (AAAA-MM-DD) fica no <input type="hidden">. */
function campoData(entrada) {
  const texto = el("span", {});
  const botao = el("button", { type: "button", class: "campo-data-botao", "aria-haspopup": "dialog", "aria-expanded": "false" }, texto, icone("M8 3v4M16 3v4M3 10h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"));
  const caixa = el("div", { class: "campo-data-calendario", role: "dialog", "aria-label": entrada.dataset.rotulo });
  caixa.hidden = true;
  const raiz = el("div", { class: "campo-data" }, botao, caixa);
  entrada.after(raiz);
  const escrever = () => {
    texto.textContent = entrada.value.split("-").reverse().join("/");
    botao.setAttribute("aria-label", `${entrada.dataset.rotulo}: ${texto.textContent}`);
  };
  const fechar = (devolverFoco) => {
    caixa.hidden = true;
    botao.setAttribute("aria-expanded", "false");
    if (devolverFoco) botao.focus();
  };
  const cal = criarCalendario(caixa, {
    escolhido: () => entrada.value || hojeLocal(),
    aoEscolher: (dia) => {
      const mudou = dia !== entrada.value;
      entrada.value = dia;
      escrever();
      fechar(true);
      if (mudou) entrada.dispatchEvent(new Event("change"));
    },
  });
  botao.addEventListener("click", () => {
    if (!caixa.hidden) return fechar();
    caixa.hidden = false;
    botao.setAttribute("aria-expanded", "true");
    // perto da borda direita (janela pequena), o calendário recua para caber
    const sobra = raiz.getBoundingClientRect().left + caixa.offsetWidth + 12 - document.documentElement.clientWidth;
    caixa.style.left = `${-Math.max(0, sobra)}px`;
    cal.mostrar(entrada.value.slice(0, 7));
    cal.focar(entrada.value);
    caixa.scrollIntoView({ block: "nearest" }); // janela baixa: rola até o calendário aparecer inteiro
  });
  document.addEventListener("pointerdown", (ev) => {
    if (!caixa.hidden && !raiz.contains(ev.target)) fechar();
  });
  raiz.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !caixa.hidden) fechar(true);
  });
  escrever();
}
campoData($("dia"));
campoData($("painel-data"));

const calAgenda = criarCalendario($("cal-agenda"), {
  escolhido: () => diaEscolhido,
  aoEscolher: (dia) => selecionarDia(dia),
  aoFalhar: (e) => ($("dia-estado").textContent = String(e)),
});

function mostrarResumoDia(texto, evidencias, citacoes) {
  textoComCitacoes(texto, $("dia-texto"), $("dia-fontes"));
  const citadas = new Set(citacoes ?? []);
  const lista = evidencias.filter((e) => citadas.has(e.id));
  $("dia-fontes").replaceChildren(...(lista.length ? lista : evidencias).map(fonte));
  $("dia-resumo").hidden = false;
}

async function selecionarDia(dia) {
  diaEscolhido = dia;
  const meu = ++pedidoDia;
  calAgenda.desenhar();
  const d = new Date(`${dia}T12:00:00`);
  const titulo = d.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("dia-titulo").textContent = titulo.charAt(0).toUpperCase() + titulo.slice(1);
  $("dia-resumo").hidden = true;
  $("dia-acoes").hidden = true;
  const info = calAgenda.info(dia);
  // números rápidos do dia (sem custo)
  const numeros = [];
  if (info) {
    numeros.push(el("span", { class: "chip forte" }, `${info.episodios} conversa(s)`), el("span", { class: "chip" }, `${durTxt(info.fala)} de fala`));
  }
  $("dia-numeros").replaceChildren(...numeros);
  if (info?.fala) {
    invoke("painel", { de: dia, ate: dia })
      .then((p) => {
        if (meu !== pedidoDia) return;
        const total = p.falantes.reduce((a, f) => a + f.segundos, 0) || 1;
        for (const f of p.falantes.slice(0, 3)) $("dia-numeros").append(el("span", { class: "chip" }, `${NOME_FALANTE[f.nome] ?? f.nome} ${pct(f.segundos / total)}`));
      })
      .catch(() => {});
  }
  esperando("dia-estado", "abrindo o resumo…");
  try {
    const r = await invoke("resumo_dia", { dia });
    if (meu !== pedidoDia) return;
    const g = r.resumo;
    if (g) {
      mostrarResumoDia(g.texto, g.evidencias, g.citacoes);
      const quando = new Date(g.criado_em);
      const feito = `resumo feito em ${quando.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} às ${quando.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
      $("dia-estado").textContent = g.atual ? feito : `${feito} · houve conversas novas depois dele`;
      $("dia-gerar").textContent = "↻ Atualizar resumo";
      $("dia-acoes").hidden = g.atual;
    } else if (info?.episodios) {
      $("dia-estado").textContent = "Este dia ainda não tem resumo.";
      $("dia-gerar").textContent = "✦ Gerar resumo deste dia";
      $("dia-acoes").hidden = false;
    } else {
      $("dia-estado").textContent = "Nada registrado neste dia.";
    }
  } catch (e) {
    if (meu === pedidoDia) $("dia-estado").textContent = String(e);
  }
}

$("dia-gerar").addEventListener("click", async () => {
  const dia = diaEscolhido;
  const meu = pedidoDia;
  $("dia-gerar").disabled = true;
  $("dia-acoes").hidden = true;
  esperando("dia-estado", "o supervisor está lendo o dia e montando o resumo… (1 a 2 minutos)");
  try {
    const r = await invoke("perguntar", { pergunta: `resumo do dia ${dia.slice(8, 10)}/${dia.slice(5, 7)}/${dia.slice(0, 4)}` });
    if (meu === pedidoDia) {
      mostrarResumoDia(r.resposta, r.evidencias, r.citacoes);
      $("dia-estado").textContent = `resumo pronto · ${(r.ms / 1000).toFixed(0)} s · US$ ${r.usd.toFixed(2)}`;
    }
    await calAgenda.mostrar(); // o ✦ aparece no dia
  } catch (e) {
    if (meu === pedidoDia) {
      $("dia-estado").textContent = String(e);
      $("dia-acoes").hidden = false;
    }
  } finally {
    $("dia-gerar").disabled = false;
  }
});

let agendaAberta = false;
async function abrirAgenda() {
  await calAgenda.mostrar();
  if (!agendaAberta) {
    agendaAberta = true;
    selecionarDia(diaEscolhido);
  }
}

// ---------------------------------------------------------------- início
listen("situacao", atualizarSituacao);
atualizarSituacao().then(carregarMicrofones);
atualizarVoz();
carregarPessoas();
setInterval(medir, 150);
carregarHoje();
setInterval(atualizarSituacao, 3000);

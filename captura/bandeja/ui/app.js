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

const hora = (iso) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const hojeLocal = () => new Date().toLocaleDateString("sv-SE"); // AAAA-MM-DD no fuso do PC

// ---------------------------------------------------------------- situação e chaves
let situacaoAtual = null;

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
    if (s.ultimo_erro) avisos.push(s.ultimo_erro);
    $("aviso").hidden = avisos.length === 0;
    $("aviso").textContent = avisos.join(" · ");
    avisoVozes(s.vozes_sugeridas ?? 0);

    $("mic-aberto").textContent = !s.mic
      ? "microfone desligado"
      : s.mic_aberto
        ? `gravando de: ${s.mic_aberto}${
            s.em_chamada
              ? " · em chamada"
              : s.modo_mic === "ambiente"
                ? " · guardando conversas com a sua voz"
                : s.modo_mic === "sempre"
                  ? " · guardando tudo ao seu redor"
                  : " · fora de chamada, a fala é descartada no PC"
          }`
        : "abrindo o microfone…";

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
      $("aviso").textContent = String(e);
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
    $("mic-aberto").textContent = "trocando de microfone…";
  } catch (e) {
    $("aviso").hidden = false;
    $("aviso").textContent = String(e);
  }
  setTimeout(atualizarSituacao, 1200);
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
    $(alvo).textContent = resta > 0 ? `${prefixo}… ${resta} s` : "processando…";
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
    resultado.textContent = "Salvando…";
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
  b.textContent = n === 1 ? "🔊 1 voz frequente sem nome: ouvir e dar nome" : `🔊 ${n} vozes frequentes sem nome: ouvir e dar nome`;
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
for (const aba of document.querySelectorAll("[role=tab]")) {
  aba.addEventListener("click", () => {
    for (const a of document.querySelectorAll("[role=tab]")) a.setAttribute("aria-selected", String(a === aba));
    for (const s of document.querySelectorAll(".aba")) s.hidden = s.id !== `aba-${aba.dataset.aba}`;
    if (aba.dataset.aba === "hoje") carregarHoje(true);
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
    $("hoje-estado").textContent = "carregando…";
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
  estado.textContent = "carregando o áudio…";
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
  $("gravacao-estado").textContent = "procurando o áudio…";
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
  $("gravacao-acao-estado").textContent = "salvando…";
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

function abrirFonte(id) {
  const item = document.querySelector(`.fonte[data-id="${CSS.escape(id)}"]`);
  if (!item) return;
  const d = item.querySelector("details");
  d.open = true;
  item.classList.add("destaque");
  item.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => item.classList.remove("destaque"), 1500);
}

function textoComCitacoes(texto) {
  const p = $("resposta-texto");
  p.replaceChildren();
  let ultimo = 0;
  for (const m of texto.matchAll(CITACAO)) {
    p.append(texto.slice(ultimo, m.index));
    const id = m[1];
    p.append(el("button", { class: "citacao", type: "button", title: "ver a fonte", onclick: () => abrirFonte(id) }, m[0]));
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
  $("pergunta-estado").textContent = "procurando na memória…";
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

$("pergunta").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) $("form-pergunta").requestSubmit();
});

// ---------------------------------------------------------------- início
listen("situacao", atualizarSituacao);
atualizarSituacao().then(carregarMicrofones);
atualizarVoz();
carregarPessoas();
setInterval(medir, 150);
carregarHoje();
setInterval(atualizarSituacao, 3000);

import { parseDiff, partialPatch } from "./patch.js";
import { highlight, langOf } from "./highlight.js";
import { makeFilter, groupKey, GROUPS, TYPES, fileIcon } from "./files.js";
import { usesConvention, suggestCommit, logSearch, parseConflicts, resolveConflicts, parseBlame, changedSpan } from "./logic.js";
const T = window.__TAURI__;
const invoke = T.core.invoke;
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const norm = (p) => p.replace(/\//g, "\\").replace(/\\$/, "");
const base = (p) => norm(p).split("\\").pop();
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DIFF_LIMIT = 4000; // linhas renderizadas antes do "mostrar tudo"
// opções do diff (botões na barra do diff): lado a lado, ignorar espaços, destacar palavra
const DIFF = Object.assign({ split: false, ws: false, word: true }, JSON.parse(localStorage.diffOpts || "{}"));
const diffFlags = () => (DIFF.ws ? ["-w"] : []);

const S = {
  repos: JSON.parse(localStorage.repos || "[]"),
  repo: localStorage.repo || null,
  tab: "changes",
  st: null, // status parseado
  state: "", // merge/rebase/...
  sel: null, // arquivo selecionado em Alterações
  diff: null, // diff atual parseado
  lineSel: new Set(),
  multi: new Set(), // arquivos selecionados com Ctrl/Shift (chave área:caminho)
  anchor: null,
  fq: "", // filtro da lista de alterações
  closed: new Set(), // grupos recolhidos (área|agrupamento|nome)
  log: [], logDone: false, logAll: false, logQuery: "", lanes: [], commit: null,
  logStale: false, // HEAD/refs mudaram desde que o histórico foi carregado
  pending: [], pendingKey: "", // commits locais ainda não enviados (mais novo primeiro)
  remotes: [],
};
// pastas e apelidos são só visuais: nada disso toca no git
S.groups = JSON.parse(localStorage.groups || "[]"); // [{ name, open, repos: [caminho] }]
S.alias = JSON.parse(localStorage.alias || "{}"); // caminho -> apelido
const label = (r) => S.alias[r] || base(r);
S.rs = {}; // status resumido de cada repositório da lateral: { n, ahead, behind }
// preferências do app (⋯ › Configurações)
const SET = Object.assign({ fetchMin: 5, fetchAll: true, notify: true, cloneDir: "" }, JSON.parse(localStorage.settings || "{}"));
const saveSet = () => (localStorage.settings = JSON.stringify(SET));
const saveRepos = () => {
  localStorage.repos = JSON.stringify(S.repos); localStorage.repo = S.repo || "";
  localStorage.groups = JSON.stringify(S.groups); localStorage.alias = JSON.stringify(S.alias);
};

// bytes vindos do Rust (blob, read_file): o IPC pode entregar ArrayBuffer ou lista de números; Uint8Array aceita os dois

// ---------- git ----------
async function git(args, { stdin = null, ok = [0], cwd = S.repo, full = false, seqEditor = null } = {}) {
  const r = await invoke("git", { cwd, args, stdin, seqEditor });
  if (!ok.includes(r.code)) throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} falhou (${r.code})`);
  return full ? r : r.stdout;
}

async function commitsIn(...range) {
  const out = await git(["log", "-n200", "--format=%H%x1f%s%x1f%an%x1f%at", ...range]).catch(() => "");
  return out.split("\n").filter(Boolean).map((l) => { const [sha, subject, author, at] = l.split("\x1f"); return { sha, subject, author, at: +at }; });
}
// sem upstream (branch não publicada) conta como pendente tudo que nenhum remote tem
const loadPending = () => (!S.st.oid || S.st.oid === "(initial)" ? [] : commitsIn(...(S.st.upstream ? ["@{u}..HEAD"] : ["HEAD", "--not", "--remotes"])));

let busy = 0;
async function run(label, fn) {
  busy++;
  setStatus(label + "…", true);
  try {
    await fn();
    setStatus(label + " ✓");
    return true;
  } catch (e) {
    toast(String(e.message || e), true);
    setStatus(label + " falhou");
    return false;
  } finally {
    busy--;
    S.logStale = true;
    await refresh(true);
  }
}

// operação que move o HEAD (reset, merge, rebase, pull…): no fim oferece "Desfazer", que volta o HEAD com reset --keep
// (--keep recusa se isso apagaria alterações não commitadas)
async function runUndo(label, fn) {
  const head = async () => (await git(["rev-parse", "HEAD"]).catch(() => "")).trim();
  const before = await head();
  const ok = await run(label, fn);
  if (ok && before && (await head()) !== before) toast(`${label}: feito.`, false, { label: "Desfazer", fn: () => run("Desfazendo " + label.toLowerCase(), () => git(["reset", "--keep", before])) });
  return ok;
}

// ---------- UI helpers ----------
function setStatus(t, spin = false) { const s = $("#status"); s.textContent = t; s.classList.toggle("busy", spin && busy > 0); }
// action: { label, fn } vira um botão no aviso (ex.: Desfazer)
function toast(msg, err = false, action = null) {
  const el = document.createElement("div");
  el.className = "toast" + (err ? " err" : "");
  el.textContent = msg;
  if (action) { const b = document.createElement("button"); b.className = "sm"; b.textContent = action.label; b.onclick = (e) => { e.stopPropagation(); el.remove(); action.fn(); }; el.append(" ", b); }
  el.onclick = () => el.remove();
  $("#toasts").append(el);
  setTimeout(() => el.remove(), err ? 12000 : action ? 12000 : 4000);
}

// html: conteúdo já escapado por quem chama
function dialog({ title, text = "", html = "", fields = [], buttons = [{ id: "ok", label: "OK" }], danger = false, noCancel = false }) {
  return new Promise((resolve) => {
    const m = $("#modal");
    m.innerHTML = `<form class="dlg ${html ? "wide" : ""}"><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ""}${html ? `<div class="rep">${html}</div>` : ""}
      ${fields.map((f) => f.type === "check"
        ? `<label class="chk"><input type="checkbox" name="${f.name}" ${f.value ? "checked" : ""}> ${esc(f.label)}</label>`
        : `<label>${esc(f.label)}<input name="${f.name}" value="${esc(f.value)}" placeholder="${esc(f.ph)}" spellcheck="false"></label>`).join("")}
      <div class="btns">${noCancel ? "" : `<button type="button" data-b="">Cancelar</button>`}
      ${buttons.map((b, i) => `<button type="${i === buttons.length - 1 ? "submit" : "button"}" data-b="${b.id}" class="${i === buttons.length - 1 ? (danger ? "danger" : "primary") : ""}">${esc(b.label)}</button>`).join("")}</div></form>`;
    m.hidden = false;
    const form = $("form", m);
    (form.querySelector("input") || form.querySelector("[type=submit]")).focus();
    const done = (id) => {
      const v = { _b: id };
      for (const f of fields) { const i = form.elements[f.name]; v[f.name] = f.type === "check" ? i.checked : i.value.trim(); }
      m.hidden = true; m.innerHTML = ""; document.removeEventListener("keydown", onKey, true);
      resolve(id ? v : null);
    };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(""); } };
    document.addEventListener("keydown", onKey, true);
    form.onsubmit = (e) => { e.preventDefault(); done(buttons[buttons.length - 1].id); };
    form.onclick = (e) => { const b = e.target.closest("button[type=button]"); if (b) done(b.dataset.b); };
  });
}
const confirmBox = async (title, text, label = "Confirmar", danger = true) => !!(await dialog({ title, text, buttons: [{ id: "ok", label }], danger }));
async function ask(title, label, value = "", ph = "") { const r = await dialog({ title, fields: [{ name: "v", label, value, ph }] }); return r && r.v ? r.v : null; }

function menu(e, items) {
  e.preventDefault(); e.stopPropagation();
  items = items.filter(Boolean);
  const m = $("#menu");
  m.innerHTML = items.map((it, i) => (it === "-" ? "<hr>" : `<div class="mi ${it.danger ? "danger" : ""}" data-i="${i}">${esc(it.label)}</div>`)).join("");
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(e.clientX, innerWidth - r.width - 6) + "px";
  m.style.top = Math.min(e.clientY, innerHeight - r.height - 6) + "px";
  m.onclick = (ev) => { const i = ev.target.dataset.i; if (i != null) { m.hidden = true; items[i].fn(); } };
}
document.addEventListener("mousedown", (e) => { if (!$("#menu").contains(e.target)) $("#menu").hidden = true; });

// painel grande sobre o app (histórico do arquivo, blame, comparar, rebase, PRs…); Esc fecha
function panel(title, html) {
  const m = $("#modal");
  m.innerHTML = `<div class="dlg huge"><div class="phead"><h3>${esc(title)}</h3><span class="spacer"></span><button class="ghost" data-x title="Fechar (Esc)">✕</button></div><div class="pbody">${html}</div></div>`;
  m.hidden = false;
  const p = $(".dlg", m);
  const close = () => { if (m.firstChild !== p) return; m.hidden = true; m.innerHTML = ""; document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape" && $("#menu").hidden) { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  $("[data-x]", p).onclick = close;
  p.close = close;
  return p;
}
// lista navegável com ↑ ↓: rows = elementos com data-i, onPick(i) desenha o conteúdo
function navList(box, count, onPick) {
  let cur = -1;
  const pick = (i) => {
    if (i < 0 || i >= count) return;
    cur = i;
    box.querySelectorAll("[data-i].on").forEach((x) => x.classList.remove("on"));
    const r = box.querySelector(`[data-i="${i}"]`); r?.classList.add("on"); r?.scrollIntoView({ block: "nearest" });
    onPick(i);
  };
  box.tabIndex = 0;
  box.onclick = (e) => { const r = e.target.closest("[data-i]"); if (r) pick(+r.dataset.i); };
  box.onkeydown = (e) => { const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (d) { e.preventDefault(); pick(Math.max(0, Math.min(count - 1, cur + d))); } };
  return pick;
}

// divisórias arrastáveis: o tamanho vira uma variável CSS salva; duplo clique volta ao padrão
const root = document.documentElement.style;
for (const k of Object.keys(localStorage)) if (k.startsWith("size--")) root.setProperty(k.slice(4), localStorage[k]);
document.addEventListener("pointerdown", (e) => {
  const g = e.target.closest(".gutter");
  if (!g || e.button !== 0) return;
  e.preventDefault();
  const x = g.dataset.axis === "x", next = g.dataset.side === "next";
  const t = next ? g.nextElementSibling : g.previousElementSibling;
  const start = x ? e.clientX : e.clientY, size = x ? t.offsetWidth : t.offsetHeight;
  g.setPointerCapture(e.pointerId);
  document.body.classList.add(x ? "resizing-x" : "resizing-y");
  g.onpointermove = (ev) => {
    const d = (x ? ev.clientX : ev.clientY) - start;
    root.setProperty(g.dataset.var, Math.max(+g.dataset.min, Math.min(+g.dataset.max, size + (next ? -d : d))) + "px");
  };
  g.onpointerup = () => {
    g.onpointermove = g.onpointerup = null;
    document.body.classList.remove("resizing-x", "resizing-y");
    localStorage["size" + g.dataset.var] = root.getPropertyValue(g.dataset.var);
  };
});
document.addEventListener("dblclick", (e) => {
  const g = e.target.closest(".gutter");
  if (g) { root.removeProperty(g.dataset.var); delete localStorage["size" + g.dataset.var]; }
});

// lista virtual: só desenha as linhas visíveis (históricos e status gigantes)
function vlist(el, items, h, row, onEnd) {
  const top = el.scrollTop;
  el.innerHTML = `<div class="vpad" style="height:${items.length * h}px"></div>`;
  const pad = el.firstChild;
  const draw = () => {
    const a = Math.max(0, Math.floor(el.scrollTop / h) - 10);
    const b = Math.min(items.length, a + Math.ceil(el.clientHeight / h) + 20);
    let html = "";
    for (let i = a; i < b; i++) html += `<div class="vrow ${row.cls?.(items[i]) || ""}" style="top:${i * h}px;height:${h}px" data-i="${i}">${row(items[i], i)}</div>`;
    pad.innerHTML = html;
    if (onEnd && b >= items.length - 5) onEnd();
  };
  el.onscroll = draw;
  el.scrollTop = top;
  draw();
}

const ago = (ts) => {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return "agora";
  for (const [n, u] of [[31536000, "a"], [2592000, "mês"], [86400, "d"], [3600, "h"], [60, "min"]]) if (s >= n) return `${Math.floor(s / n)} ${u}`;
};

function pathHtml(p) {
  const i = p.lastIndexOf("/");
  return i < 0 ? esc(p) : `<span class="d">${esc(p.slice(0, i + 1))}</span>${esc(p.slice(i + 1))}`;
}

// ---------- repos ----------
function renderRepos() {
  const q = $("#repoFilter").value.toLowerCase();
  const match = (r) => !q || label(r).toLowerCase().includes(q) || r.toLowerCase().includes(q);
  const sub = (r) => (r === S.repo && S.st ? "⎇ " + S.st.head : S.alias[r] ? base(r) : r);
  const badges = (r) => {
    const x = S.rs[r]; if (!x) return "";
    return `<span class="rbs">${x.n ? `<span class="rb ch" title="${x.n} alteração(ões)">●${x.n}</span>` : ""}${x.ahead ? `<span class="rb up" title="${x.ahead} commit(s) para enviar">↑${x.ahead}</span>` : ""}${x.behind ? `<span class="rb dn" title="${x.behind} commit(s) novo(s) no remoto">↓${x.behind}</span>` : ""}</span>`;
  };
  const item = (r) => `<div class="repo ${r === S.repo ? "on" : ""}" draggable="true" data-r="${esc(r)}" title="${esc(r)}"><div class="rl1"><span class="grow">${esc(label(r))}</span>${badges(r)}</div><small>${esc(sub(r))}</small></div>`;
  const grouped = new Set(S.groups.flatMap((g) => g.repos));
  let html = S.groups.map((g, gi) => {
    const list = g.repos.filter((r) => S.repos.includes(r) && match(r));
    if (q && !list.length) return "";
    const open = g.open || !!q;
    return `<div class="grp" data-g="${gi}"><span class="car">${open ? "▾" : "▸"}</span><span class="grow">${esc(g.name)}</span><span class="dim">${list.length}</span></div>${open ? list.map(item).join("") : ""}`;
  }).join("");
  const rest = S.repos.filter((r) => !grouped.has(r) && match(r));
  if (S.groups.length && rest.length) html += `<div class="grp loose" data-g="-1"><span class="car"></span><span class="grow">Sem pasta</span><span class="dim">${rest.length}</span></div>`;
  $("#repoList").innerHTML = html + rest.map(item).join("");
}

function moveRepo(r, gi) {
  for (const g of S.groups) g.repos = g.repos.filter((x) => x !== r);
  if (gi >= 0) { const g = S.groups[gi]; g.repos.push(r); g.repos.sort((a, b) => label(a).localeCompare(label(b))); g.open = true; }
  saveRepos(); renderRepos();
}
async function newGroup(withRepo = null) {
  const name = await ask("Nova pasta", "Nome da pasta", "", "Distrito, CPX-XP…");
  if (!name) return;
  S.groups.push({ name, open: true, repos: [] });
  S.groups.sort((a, b) => a.name.localeCompare(b.name));
  if (withRepo) moveRepo(withRepo, S.groups.findIndex((g) => g.name === name));
  else { saveRepos(); renderRepos(); }
}
function removeRepo(r) {
  S.repos = S.repos.filter((x) => x !== r);
  for (const g of S.groups) g.repos = g.repos.filter((x) => x !== r);
  delete S.alias[r];
  if (S.repo === r) S.repo = S.repos[0] || null;
  saveRepos(); openRepo(S.repo);
}

$("#newGroup").onclick = () => newGroup();
$("#repoFilter").oninput = renderRepos;
$("#repoList").onclick = (e) => {
  const g = e.target.closest(".grp");
  if (g && +g.dataset.g >= 0) { const grp = S.groups[g.dataset.g]; grp.open = !grp.open; saveRepos(); return renderRepos(); }
  const r = e.target.closest(".repo"); if (r) openRepo(r.dataset.r);
};
$("#repoList").oncontextmenu = (e) => {
  const g = e.target.closest(".grp");
  if (g && +g.dataset.g >= 0) {
    const grp = S.groups[g.dataset.g];
    return menu(e, [
      { label: "Renomear pasta…", fn: async () => { const n = await ask("Renomear pasta", "Nome", grp.name); if (n) { grp.name = n; saveRepos(); renderRepos(); } } },
      { label: "Excluir pasta (os repositórios continuam na lista)", danger: true, fn: () => { S.groups.splice(S.groups.indexOf(grp), 1); saveRepos(); renderRepos(); } },
    ]);
  }
  const r = e.target.closest(".repo")?.dataset.r;
  if (!r) return;
  const cur = S.groups.findIndex((x) => x.repos.includes(r));
  menu(e, [
    { label: "Apelido…", fn: async () => {
      const v = await dialog({ title: "Apelido do repositório", text: "Só muda o nome mostrado aqui no app. Pasta, remote e git continuam iguais.\nDeixe vazio para voltar ao nome da pasta.", fields: [{ name: "a", label: "Apelido", value: S.alias[r] || "", ph: base(r) }], buttons: [{ id: "ok", label: "Salvar" }] });
      if (!v) return;
      if (v.a) S.alias[r] = v.a; else delete S.alias[r];
      saveRepos(); renderRepos();
      if (r === S.repo) $("#repoTitle").textContent = label(r);
    } },
    ...S.groups.map((x, gi) => gi !== cur && { label: `Mover para “${x.name}”`, fn: () => moveRepo(r, gi) }),
    { label: "Mover para nova pasta…", fn: () => newGroup(r) },
    cur >= 0 && { label: "Tirar da pasta", fn: () => moveRepo(r, -1) },
    "-",
    { label: "Abrir no VS Code", fn: () => invoke("open_in", { app: "code", path: r }).catch(toast) },
    { label: "Abrir no Explorer", fn: () => T.opener.openPath(r) },
    { label: "Abrir terminal aqui", fn: () => invoke("open_in", { app: "terminal", path: r }).catch(toast) },
    "-",
    { label: "Remover da lista", danger: true, fn: () => removeRepo(r) },
  ]);
};
// arrastar repositório para uma pasta (ou para "Sem pasta")
$("#repoList").ondragstart = (e) => { const r = e.target.closest(".repo"); if (r) e.dataTransfer.setData("text/blzr-repo", r.dataset.r); };
$("#repoList").ondragover = (e) => {
  const g = e.target.closest(".grp");
  document.querySelectorAll(".grp.drop").forEach((x) => x !== g && x.classList.remove("drop"));
  if (g) { e.preventDefault(); g.classList.add("drop"); }
};
$("#repoList").ondragleave = (e) => e.target.closest?.(".grp")?.classList.remove("drop");
$("#repoList").ondrop = (e) => {
  const g = e.target.closest(".grp"), r = e.dataTransfer.getData("text/blzr-repo");
  g?.classList.remove("drop");
  if (g && r) { e.preventDefault(); moveRepo(r, +g.dataset.g); }
};

async function addRepo(dir) {
  dir = norm(dir);
  let top;
  try { top = norm((await git(["rev-parse", "--show-toplevel"], { cwd: dir })).trim()); }
  catch {
    if (!(await confirmBox("Não é um repositório", `${dir}\n\nCriar um repositório git aqui (git init)?`, "git init", false))) return;
    await git(["init"], { cwd: dir });
    top = dir;
  }
  if (!S.repos.includes(top)) S.repos.push(top);
  S.repos.sort((a, b) => base(a).localeCompare(base(b)));
  openRepo(top);
}
$("#addRepo").onclick = async () => { const d = await T.dialog.open({ directory: true, title: "Escolha o repositório" }); if (d) addRepo(d); };
$("#scanRepos").onclick = async () => {
  const d = await T.dialog.open({ directory: true, title: "Pasta com vários repositórios" });
  if (!d) return;
  const found = await invoke("find_repos", { root: d });
  const n = found.map(norm).filter((r) => !S.repos.includes(r));
  S.repos.push(...n);
  S.repos.sort((a, b) => base(a).localeCompare(base(b)));
  saveRepos(); renderRepos();
  toast(`${n.length} repositório(s) adicionado(s)`);
  if (!S.repo && S.repos.length) openRepo(S.repos[0]);
};
// ---------- clonar (lista os repositórios da conta logada no gh) ----------
const ghSlug = (url) => url.match(/github\.com[:/]([^\s/]+\/[^\s/]+?)(?:\.git)?\/?(?:\s|$)/)?.[1].toLowerCase();
let ghFresh = false; // já buscou nesta sessão do app

async function fetchGhRepos() {
  const r = await invoke("gh", { args: ["api", "user/repos", "--paginate", "-X", "GET", "-f", "per_page=100", "-f", "affiliation=owner,collaborator,organization_member", "-f", "sort=pushed", "--jq", '.[] | [.full_name, .private, (.description // ""), .clone_url] | @tsv'] });
  if (r.code) throw new Error(/auth login|not logged|authenticat/i.test(r.stderr) ? "O GitHub CLI não está logado. Rode no terminal: gh auth login" : r.stderr.trim() || "gh falhou");
  const list = r.stdout.split("\n").filter(Boolean).map((l) => { const [name, priv, desc, url] = l.split("\t"); return { name, priv: priv === "true", desc, url }; });
  localStorage.ghRepos = JSON.stringify(list);
  ghFresh = true;
  return list;
}

async function clonedSlugs() {
  const outs = await Promise.all(S.repos.map((r) => git(["remote", "-v"], { cwd: r }).catch(() => "")));
  return new Set(outs.join("\n").split("\n").map(ghSlug).filter(Boolean));
}

async function cloneDialog() {
  const m = $("#modal");
  let list = JSON.parse(localStorage.ghRepos || "null"), picked = null, error = "", loading = false;
  // padrão: a pasta onde já estão os seus repositórios (ex.: D:\GitHub)
  let parent = SET.cloneDir || localStorage.cloneParent || (S.repos[0] ? norm(S.repos[0]).replace(/\\[^\\]+$/, "") : "");
  const cloned = await clonedSlugs();
  m.innerHTML = `<div class="dlg wide"><h3>Clonar repositório</h3>
    <div class="row"><input id="clQ" placeholder="Filtrar seus repositórios do GitHub, ou colar uma URL" spellcheck="false" /><button id="clRef" title="Buscar de novo na sua conta do GitHub">Atualizar</button></div>
    <div class="clist pick" id="clList"></div>
    <div class="row"><span class="dim">Clonar em</span><span id="clDir" class="mono grow"></span><button id="clPick">Alterar pasta</button></div>
    <div class="btns"><button id="clCancel">Cancelar</button><button id="clGo" class="primary" disabled>Clonar</button></div></div>`;
  m.hidden = false;
  const q = $("#clQ"), box = $("#clList");
  const isUrl = (s) => /^(https?:\/\/|git@|ssh:\/\/)/.test(s);
  const nameOf = (p) => p.url.replace(/\.git\/?$/, "").split(/[/:]/).pop();
  const draw = () => {
    const f = q.value.trim().toLowerCase();
    if (isUrl(f)) picked = { name: q.value.trim(), url: q.value.trim() };
    else if (picked && isUrl(picked.url) && !list?.some((r) => r.url === picked.url)) picked = null;
    const avail = (list || []).filter((r) => !cloned.has(r.name.toLowerCase()) && (!f || r.name.toLowerCase().includes(f) || r.desc.toLowerCase().includes(f)));
    box.innerHTML = error ? `<div class="note err">${esc(error)}</div>`
      : !list ? `<div class="note">Carregando repositórios da sua conta…</div>`
      : isUrl(f) ? `<div class="note">Clonar a URL digitada.</div>`
      : avail.length ? avail.map((r) => `<div data-u="${esc(r.url)}" class="${picked?.url === r.url ? "on" : ""}"><span class="grow"><b>${esc(r.name)}</b>${r.desc ? ` <span class="dim">— ${esc(r.desc)}</span>` : ""}</span>${r.priv ? `<span class="ref">privado</span>` : ""}</div>`).join("")
      : `<div class="note">${f ? "Nenhum repositório com esse nome." : "Você já tem todos os seus repositórios no app."}</div>`;
    if (loading && list) box.insertAdjacentHTML("afterbegin", `<div class="note">Atualizando…</div>`);
    $("#clDir").textContent = parent ? parent + (picked ? "\\" + nameOf(picked) : "") : "(escolha uma pasta)";
    $("#clGo").disabled = !picked;
  };
  const load = async () => {
    loading = true; error = ""; $("#clRef").classList.add("loading"); draw();
    try { list = await fetchGhRepos(); } catch (e) { error = e.message; }
    loading = false; $("#clRef")?.classList.remove("loading"); if (!m.hidden) draw();
  };
  const close = () => { m.hidden = true; m.innerHTML = ""; document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  q.oninput = draw;
  box.onclick = (e) => { const r = e.target.closest("[data-u]"); if (r) { picked = list.find((x) => x.url === r.dataset.u); draw(); } };
  box.ondblclick = (e) => { if (e.target.closest("[data-u]")) $("#clGo").click(); };
  $("#clRef").onclick = load;
  $("#clCancel").onclick = close;
  $("#clPick").onclick = async () => { const d = await T.dialog.open({ directory: true, title: "Clonar dentro de qual pasta?" }); if (d) { parent = norm(d); localStorage.cloneParent = parent; draw(); } };
  $("#clGo").onclick = async () => {
    if (!parent) { await $("#clPick").onclick(); if (!parent) return; }
    const p = picked, name = nameOf(p);
    close();
    if (await run("Clonando " + name, () => git(["clone", "--", p.url, name], { cwd: parent }))) addRepo(parent + "\\" + name);
  };
  q.focus();
  draw();
  if (!list || !ghFresh) load();
}
$("#cloneRepo").onclick = cloneDialog;

async function openRepo(r) {
  S.repo = r; S.st = null; S.sel = null; S.multi.clear(); S.anchor = null; S.diff = null; S.log = []; S.logDone = false; S.commit = null; S.pending = []; S.pendingKey = "";
  saveRepos();
  $("#repoTitle").textContent = r ? label(r) : "";
  if (!r) { renderRepos(); renderEmpty(); return; }
  invoke("watch", { path: r }).catch((e) => toast("Watcher: " + e, true));
  S.remotes = (await git(["remote"]).catch(() => "")).split("\n").filter(Boolean);
  await refresh(true);
}

function renderEmpty() {
  $("#view").innerHTML = `<div class="empty grow"><p>Nenhum repositório aberto.</p>
    <button data-click="addRepo">Adicionar repositório</button>
    <button data-click="scanRepos">Importar todos de uma pasta (ex.: D:\\GitHub)</button></div>`;
  $("#view").onclick = (e) => { const id = e.target.dataset.click; if (id) $("#" + id).click(); };
  $("#branchBtn").textContent = ""; $("#changeCount").textContent = ""; $("#banner").hidden = true;
}

// ---------- status de todos os repositórios (lateral) ----------
async function repoStatus(r) {
  const out = await git(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal"], { cwd: r }).catch(() => null);
  if (out == null) return;
  const st = parseStatus(out), prev = S.rs[r];
  S.rs[r] = { n: st.files.length, ahead: st.ahead, behind: st.behind };
  if (SET.notify && prev && st.behind > prev.behind) toast(`${label(r)}: ↓${st.behind} commit(s) novo(s) em ${st.upstream}`);
}
let scanAt = Date.now(); // o foco da janela ao abrir não antecipa a varredura da lateral
async function scanRepos(force = false) {
  if (!force && Date.now() - scanAt < 60000) return; // foco da janela: no máximo 1x por minuto
  scanAt = Date.now();
  // um por vez: logo depois de ligar o PC o disco está frio e vários git status juntos travam tudo
  for (const r of S.repos.filter((x) => x !== S.repo)) { await repoStatus(r); renderRepos(); }
}
// fetch silencioso: o repositório aberto e, se ligado, todos os outros (um por vez)
let fetching = false;
async function backgroundFetch() {
  if (fetching || busy) return;
  fetching = true;
  try {
    if (S.repo && !S.state) {
      const before = S.st?.behind || 0;
      await git(["fetch", "--all", "--prune", "--quiet"]).catch(() => {});
      await refresh();
      if (SET.notify && S.st && S.st.behind > before) toast(`${label(S.repo)}: ↓${S.st.behind} commit(s) novo(s) em ${S.st.upstream}. Use Pull.`);
    }
    if (SET.fetchAll) for (const r of S.repos.filter((x) => x !== S.repo)) { await git(["fetch", "--all", "--prune", "--quiet"], { cwd: r }).catch(() => {}); await repoStatus(r); }
    renderRepos();
  } finally { fetching = false; }
}
let fetchTimer = null;
const scheduleFetch = () => { clearInterval(fetchTimer); if (SET.fetchMin > 0) fetchTimer = setInterval(backgroundFetch, SET.fetchMin * 60000); };

// ---------- status ----------
function parseStatus(out) {
  const st = { head: "", oid: "", upstream: "", ahead: 0, behind: 0, files: [] };
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith("# ")) {
      const [k, ...v] = p.slice(2).split(" ");
      if (k === "branch.head") st.head = v.join(" ");
      else if (k === "branch.oid") st.oid = v[0];
      else if (k === "branch.upstream") st.upstream = v.join(" ");
      else if (k === "branch.ab") { st.ahead = +v[0]; st.behind = -v[1]; }
      continue;
    }
    const f = p.split(" ");
    if (p[0] === "1") st.files.push({ xy: f[1], path: f.slice(8).join(" ") });
    else if (p[0] === "2") st.files.push({ xy: f[1], path: f.slice(9).join(" "), orig: parts[++i] });
    else if (p[0] === "u") st.files.push({ xy: f[1], path: f.slice(10).join(" "), conflict: true });
    else if (p[0] === "?") st.files.push({ xy: "??", path: p.slice(2), untracked: true });
  }
  return st;
}

// full=false (watcher/foco): só redesenha abas que mostram arquivos; as outras só após uma ação
let refreshing = null, again = null;
async function refresh(full = false) {
  if (!S.repo) return;
  if (refreshing) { again = again || full; return refreshing; }
  refreshing = (async () => {
    const t0 = performance.now();
    try {
      const [out, state] = await Promise.all([
        git(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]),
        invoke("repo_state", { cwd: S.repo }),
      ]);
      const prevOid = S.st?.oid;
      S.st = parseStatus(out);
      S.state = state;
      S.rs[S.repo] = { n: S.st.files.length, ahead: S.st.ahead, behind: S.st.behind };
      const ms = performance.now() - t0;
      if (ms > 800 && !localStorage["warned:" + S.repo]) {
        localStorage["warned:" + S.repo] = 1;
        toast(`Status levou ${Math.round(ms)} ms. Use ⋯ › Otimizar repositório.`);
      }
      if (prevOid !== S.st.oid) S.logStale = true;
      const key = S.st.oid + S.st.upstream + S.st.ahead;
      if (key !== S.pendingKey) { S.pendingKey = key; S.pending = await loadPending(); }
      renderTop();
      if (full || S.tab === "changes" || S.tab === "history") renderTab();
    } catch (e) {
      $("#view").innerHTML = `<div class="empty grow">${esc(e.message || e)}</div>`;
    }
  })();
  await refreshing;
  refreshing = null;
  if (again !== null) { const f = again; again = null; refresh(f); }
}

function renderTop() {
  const st = S.st;
  $("#branchBtn").textContent = "⎇ " + (st.head === "(detached)" ? st.oid.slice(0, 8) + " (detached)" : st.head);
  if (!$("#pullBtn").classList.contains("loading")) $("#pullBtn").textContent = "Pull" + (st.behind ? ` ↓${st.behind}` : "");
  if (!$("#pushBtn").classList.contains("loading")) $("#pushBtn").textContent = st.upstream ? "Push" + (st.ahead ? ` ↑${st.ahead}` : "") : "Publicar branch";
  $("#pushBtn").title = S.pending.length ? "Não enviados:\n" + S.pending.slice(0, 15).map((c) => "• " + c.subject).join("\n") : "Nada para enviar";
  $("#changeCount").textContent = st.files.length || "";
  renderRepos();
  const b = $("#banner");
  if (S.state) {
    const conflicts = st.files.filter((f) => f.conflict).length;
    b.className = "";
    b.innerHTML = `<b>${S.state} em andamento</b><span>${conflicts ? `${conflicts} conflito(s) para resolver` : "sem conflitos — pode continuar"}</span><span class="spacer"></span>
      <button id="bAbort">Abortar</button><button id="bCont" class="primary" ${conflicts ? "disabled" : ""}>Continuar</button>`;
    b.hidden = false;
    $("#bAbort").onclick = async () => { if (await confirmBox(`Abortar ${S.state}?`, "Volta ao estado anterior.")) run("Abortando", () => git([S.state, "--abort"])); };
    $("#bCont").onclick = () => run("Continuando", () => git(S.state === "merge" ? ["commit", "--no-edit"] : [S.state, "--continue"]));
  } else if (!b.classList.contains("info")) b.hidden = true;
}

// ---------- abas ----------
$("#tabs").onclick = (e) => { const b = e.target.closest("button"); if (b) { S.tab = b.dataset.tab; renderTab(); } };
let renderSeq = 0; // abas que carregam dados: só a renderização mais recente desenha
function renderTab() {
  renderSeq++;
  for (const b of $("#tabs").children) b.classList.toggle("on", b.dataset.tab === S.tab);
  if (!S.repo) return renderEmpty();
  if (!S.st) return;
  ({ changes: viewChanges, history: viewHistory, branches: viewBranches, stash: viewStash, worktrees: viewWorktrees, prs: viewPRs })[S.tab]();
}

// ---------- Alterações ----------
function fileItems() {
  const f = S.st.files, items = [];
  const conflicts = f.filter((x) => x.conflict);
  const staged = f.filter((x) => !x.conflict && !x.untracked && x.xy[0] !== ".");
  const unstaged = f.filter((x) => !x.conflict && (x.untracked || x.xy[1] !== "."));
  const filt = makeFilter(S.fq), by = localStorage.groupBy || "";
  const group = (label, list, area, act) => {
    let rows = list.map((x) => ({ ...x, area, code: area === "staged" ? x.xy[0] : x.untracked ? "?" : area === "conflict" ? "U" : x.xy[1] }));
    if (filt) rows = rows.filter(filt);
    if (!rows.length) return;
    items.push({ h: true, label, n: filt ? `${rows.length} de ${list.length}` : rows.length, area, act, files: rows, part: !!filt });
    if (!by) return items.push(...rows);
    const m = new Map();
    for (const r of rows) { const k = groupKey(r, by); m.has(k) ? m.get(k).push(r) : m.set(k, [r]); }
    for (const [k, fs] of [...m].sort((a, b) => a[0].localeCompare(b[0]))) {
      const ck = `${area}|${by}|${k}`, closed = S.closed.has(ck);
      items.push({ h: true, sub: true, label: k, n: fs.length, area, files: fs, ck, closed });
      if (!closed) items.push(...fs);
    }
  };
  group("Conflitos", conflicts, "conflict");
  group("Em stage", staged, "staged", "Tirar tudo");
  group("Alterações", unstaged, "unstaged", "Stage tudo");
  return items;
}

function viewChanges() {
  const v = $("#view");
  if (!$("#fileList", v)) {
    v.innerHTML = `<div class="col left">
        <div class="ftools">
          <input id="fq" placeholder="Filtrar…  ext:lua  tipo:M  nome:  pasta:  res:" spellcheck="false"
            title="Termos separados por espaço; todos precisam bater.&#10;texto solto: parte do caminho&#10;ext:lua,js · tipo:M / tipo:novo / tipo:excluido · nome:grip · pasta:weapons · res:dtt_jobs&#10;-termo exclui (ex.: -ext:ydr)&#10;Esc limpa" />
          <select id="fby" title="Agrupar por">
            <option value="">Agrupar: padrão</option>${Object.entries(GROUPS).map(([k, l]) => `<option value="${k}">Agrupar: ${l}</option>`).join("")}
          </select>
        </div>
        <div id="fileList" class="vlist"></div>
        <div class="gutter y" data-axis="y" data-side="next" data-var="--commit-h" data-min="150" data-max="700"></div>
        <form id="commitBox">
          <input id="cSum" placeholder="Resumo do commit (obrigatório)" spellcheck="false" />
          <textarea id="cDesc" placeholder="Descrição" spellcheck="false"></textarea>
          <label class="row dim"><input type="checkbox" id="cAmend" /> Amend (alterar o último commit)</label>
          <div class="row"><button type="submit" class="primary" id="cBtn">Commit</button><button type="button" id="cPush">Commit &amp; Push</button></div>
        </form>
        <div id="lastCommit"></div>
      </div>
      <div class="gutter" data-axis="x" data-var="--left-w" data-min="220" data-max="1400"></div>
      <div class="col grow"><div class="bar" id="diffBar"></div><div class="diff" id="diffPane"></div></div>`;
    const sum = $("#cSum"), desc = $("#cDesc");
    sum.value = localStorage["msg:" + S.repo] || "";
    sum.oninput = () => (localStorage["msg:" + S.repo] = sum.value);
    $("#commitBox").onsubmit = (e) => { e.preventDefault(); commit(false); };
    $("#cPush").onclick = () => commit(true);
    desc.onkeydown = sum.onkeydown = (e) => {
      if (e.key === "Enter" && e.ctrlKey) commit(false);
      // Tab com o resumo vazio aceita a sugestão "tipo(resource): "
      if (e.key === "Tab" && e.target === sum && !sum.value && sum.dataset.sug) { e.preventDefault(); sum.value = sum.dataset.sug; sum.oninput(); }
    };
    $("#cAmend").onchange = async (e) => {
      if (e.target.checked && !sum.value) {
        const [s, ...d] = (await git(["log", "-1", "--format=%B"]).catch(() => "")).trim().split("\n");
        sum.value = s || ""; desc.value = d.join("\n").trim();
      }
    };
    const fq = $("#fq"), fby = $("#fby");
    fq.value = S.fq; fby.value = localStorage.groupBy || "";
    fq.oninput = () => { S.fq = fq.value; drawFiles(); };
    fq.onkeydown = (e) => { if (e.key === "Escape" && fq.value) { e.stopPropagation(); fq.value = S.fq = ""; drawFiles(); } };
    fby.onchange = () => { localStorage.groupBy = fby.value; drawFiles(); };
    const list = $("#fileList");
    // clique: só ele; Ctrl: alterna; Shift: intervalo desde o último clique (como no Explorer)
    list.onclick = (e) => {
      const row = e.target.closest(".vrow"); if (!row) return;
      const i = +row.dataset.i, items = list._items, it = items[i];
      const act = e.target.closest(".act");
      // cabeçalho de grupo, ou área com filtro: age só nos arquivos listados embaixo dele
      if (act && it.h) return fileAction(it.sub || it.part ? it.files : [it], it.sub || it.part ? (it.area === "staged" ? "unstage" : "stage") : act.dataset.a);
      if (act) return fileAction(!S.multi.has(keyOf(it)) ? [it] : selectedFiles(), act.dataset.a);
      if (it.sub) { it.closed ? S.closed.delete(it.ck) : S.closed.add(it.ck); return drawFiles(); }
      if (it.h) return;
      if (e.ctrlKey) { S.multi.has(keyOf(it)) ? S.multi.delete(keyOf(it)) : S.multi.add(keyOf(it)); S.anchor = i; }
      else if (e.shiftKey && S.anchor != null) {
        const [a, b] = [Math.min(S.anchor, i), Math.max(S.anchor, i)];
        S.multi = new Set(items.slice(a, b + 1).filter((x) => !x.h).map(keyOf));
      } else { S.multi = new Set([keyOf(it)]); S.anchor = i; }
      S.sel = { path: it.path, area: it.area };
      S.lineSel.clear(); drawFiles(); showDiff();
    };
    list.ondblclick = (e) => {
      const it = list._items[e.target.closest(".vrow")?.dataset.i];
      if (it && !it.h && !e.target.closest(".act")) fileAction(S.multi.has(keyOf(it)) ? selectedFiles() : [it], it.area === "staged" ? "unstage" : "stage");
    };
    list.oncontextmenu = (e) => {
      const i = e.target.closest(".vrow")?.dataset.i, it = list._items[i];
      if (!it || it.h) return;
      if (!S.multi.has(keyOf(it))) { S.multi = new Set([keyOf(it)]); S.anchor = +i; S.sel = { path: it.path, area: it.area }; drawFiles(); showDiff(); }
      const sel = selectedFiles();
      sel.length > 1 ? multiMenu(e, sel) : fileMenu(e, it);
    };
  }
  drawFiles();
  updateSuggestion();
  const lc = $("#lastCommit"), p = S.pending;
  lc.innerHTML = p.length ? `<div class="pend-strip"><div class="grow"><b>↑ ${p.length} não enviado(s)</b> · último: <span title="${esc(p[0].subject)}">${esc(p[0].subject)}</span> <span class="dim">${ago(p[0].at)}</span></div>
    <button class="sm" data-l="undo">Desfazer</button><button class="sm" data-l="see">Ver</button></div>` : "";
  lc.onclick = (e) => {
    const l = e.target.dataset.l;
    if (l === "undo") undoCommit(p[0]);
    if (l === "see") { S.tab = "history"; renderTab(); }
  };
  const items = $("#fileList")._items;
  if (S.sel && !items.some((x) => !x.h && x.path === S.sel.path && x.area === S.sel.area)) {
    const same = items.find((x) => !x.h && x.path === S.sel.path); // arquivo mudou de área (ex.: stage parcial)
    S.sel = same ? { path: same.path, area: same.area } : null;
  }
  showDiff();
}

// sugestão no padrão do repositório (só se ele já usa "tipo(escopo): "), a partir do que está em stage
const convCache = {};
async function updateSuggestion() {
  const repo = S.repo;
  if (!(repo in convCache)) convCache[repo] = usesConvention((await git(["log", "-n30", "--format=%s"]).catch(() => "")).split("\n").filter(Boolean));
  const sum = $("#cSum");
  if (!sum || repo !== S.repo || !S.st) return;
  const staged = S.st.files.filter((x) => !x.conflict && !x.untracked && x.xy[0] !== ".").map((x) => ({ path: x.path, code: x.xy[0] }));
  const files = staged.length ? staged : S.st.files.map((x) => ({ path: x.path, code: x.untracked ? "?" : x.xy[1] }));
  const sug = convCache[repo] ? suggestCommit(files) : "";
  sum.dataset.sug = sug;
  sum.placeholder = sug ? `${sug}…   (Tab usa a sugestão)` : "Resumo do commit (obrigatório)";
}

function drawFiles() {
  const list = $("#fileList");
  const items = fileItems();
  list._items = items;
  if (!S.st.files.length) { list.innerHTML = `<div class="empty">Nada para commitar ✓</div>`; return; }
  if (!items.length) { list.innerHTML = `<div class="empty">Nenhum arquivo bate com o filtro.</div>`; return; }
  const ico = (p) => { const [t, bg, fg = "#fff"] = fileIcon(p); return `<span class="fi" style="background:${bg};color:${fg}">${esc(t)}</span>`; };
  const subAct = (it) => (it.area === "conflict" ? "" : `<button class="sm act" data-a="grp">${it.area === "staged" ? "−" : "+"}</button>`);
  const row = (it) => it.sub
    ? `<span class="car">${it.closed ? "▸" : "▾"}</span><span class="path" title="${esc(it.label)}">${esc(it.label)}</span><span class="dim">${it.n}</span>${subAct(it)}`
    : it.h
    ? `<span>${esc(it.label)} · ${it.n}</span>${it.act ? `<button class="sm act" style="visibility:visible" data-a="${it.area === "staged" ? "unstageAll" : "stageAll"}">${it.part ? (it.area === "staged" ? "Tirar estes" : "Stage estes") : it.act}</button>` : ""}`
    : `${ico(it.path)}<span class="path" title="${esc(it.orig ? it.orig + " → " + it.path : it.path)}">${pathHtml(it.path)}</span>
       <span class="st st-${esc(it.code)}" title="${esc(TYPES[it.code] || it.code)}">${esc(it.code)}</span>
       <button class="sm act" data-a="${it.area === "staged" ? "unstage" : it.area === "conflict" ? "resolve" : "stage"}">${it.area === "staged" ? "−" : it.area === "conflict" ? "✓" : "+"}</button>`;
  const live = new Set(items.filter((x) => !x.h).map(keyOf));
  for (const k of S.multi) if (!live.has(k)) S.multi.delete(k); // some o que mudou de área ou foi commitado
  row.cls = (it) => (it.sub ? "gsub" : it.h ? "ghead" : S.multi.has(keyOf(it)) || (S.sel && it.path === S.sel.path && it.area === S.sel.area) ? "on" : "");
  vlist(list, items, 26, row);
}

const keyOf = (it) => it.area + ":" + it.path;
const selectedFiles = () => ($("#fileList")._items || []).filter((x) => !x.h && S.multi.has(keyOf(x)));
// caminhos pelo stdin: centenas de arquivos não estouram o limite de linha de comando do Windows
const viaStdin = (cmd, paths) => git([...cmd, "--pathspec-from-file=-", "--pathspec-file-nul"], { stdin: paths.join("\0") });

async function fileAction(items, a) {
  const pick = (area) => items.filter((x) => x.area === area).flatMap((x) => (x.orig ? [x.orig, x.path] : [x.path]));
  const n = () => (items.length > 1 ? ` (${items.length})` : "");
  if (a === "stage") return run("Stage" + n(), () => viaStdin(["add", "-A"], pick("unstaged")));
  if (a === "unstage") return run("Unstage" + n(), () => viaStdin(["restore", "--staged"], pick("staged")));
  if (a === "resolve") return run("Marcando resolvido", () => viaStdin(["add"], pick("conflict")));
  if (a === "stageAll") return run("Stage tudo", () => git(["add", "-A"]));
  if (a === "unstageAll") return run("Unstage tudo", () => git(["reset", "-q"]));
}

function fileMenu(e, it) {
  const abs = S.repo + "\\" + norm(it.path);
  const ext = it.path.includes(".") ? "*." + it.path.split(".").pop() : null;
  menu(e, [
    it.area === "unstaged" && { label: "Stage", fn: () => fileAction([it], "stage") },
    it.area === "staged" && { label: "Unstage", fn: () => fileAction([it], "unstage") },
    it.area === "conflict" && { label: "Usar a versão --ours (minha)", fn: () => run("Usando ours", async () => { await git(["checkout", "--ours", "--", it.path]); await git(["add", "--", it.path]); }) },
    it.area === "conflict" && { label: "Usar a versão --theirs (deles)", fn: () => run("Usando theirs", async () => { await git(["checkout", "--theirs", "--", it.path]); await git(["add", "--", it.path]); }) },
    it.area === "conflict" && { label: "Marcar como resolvido", fn: () => fileAction([it], "resolve") },
    "-",
    { label: "Abrir no VS Code", fn: () => invoke("open_in", { app: "code", path: abs }).catch(toast) },
    { label: "Mostrar no Explorer", fn: () => T.opener.revealItemInDir(abs) },
    { label: "Copiar caminho", fn: () => navigator.clipboard.writeText(it.path) },
    !it.untracked && { label: "Histórico do arquivo", fn: () => fileHistory(it.orig || it.path) },
    !it.untracked && { label: "Blame (quem mexeu em cada linha)", fn: () => blameView(it.orig || it.path) },
    it.untracked && { label: `Ignorar este arquivo`, fn: () => ignore(it.path) },
    it.untracked && ext && { label: `Ignorar todos ${ext}`, fn: () => ignore(ext) },
    "-",
    it.area === "unstaged" && { label: "Descartar alterações", danger: true, fn: () => discard([it]) },
    { label: "Descartar TODAS as alterações…", danger: true, fn: () => discardAll() },
  ]);
}

function multiMenu(e, sel) {
  const by = (a) => sel.filter((x) => x.area === a);
  const [uns, stg, cf] = [by("unstaged"), by("staged"), by("conflict")];
  menu(e, [
    uns.length && { label: `Stage ${uns.length} arquivo(s)`, fn: () => fileAction(uns, "stage") },
    stg.length && { label: `Unstage ${stg.length} arquivo(s)`, fn: () => fileAction(stg, "unstage") },
    cf.length && { label: `Marcar ${cf.length} como resolvido(s)`, fn: () => fileAction(cf, "resolve") },
    { label: "Copiar caminhos", fn: () => navigator.clipboard.writeText(sel.map((x) => x.path).join("\n")) },
    "-",
    uns.length && { label: `Descartar ${uns.length} arquivo(s)`, danger: true, fn: () => discard(uns) },
  ]);
}

async function ignore(pattern) {
  await invoke("append_gitignore", { repo: S.repo, line: "/" === pattern[0] || pattern.startsWith("*") ? pattern : "/" + pattern }).catch((e) => toast(e, true));
  refresh();
}

async function discard(items) {
  const shown = items.slice(0, 15).map((i) => i.path).join("\n") + (items.length > 15 ? `\n… e mais ${items.length - 15}` : "");
  if (!(await confirmBox(`Descartar ${items.length} arquivo(s)?`, shown + "\n\nIsso não pode ser desfeito.", "Descartar"))) return;
  const tracked = items.filter((i) => !i.untracked).map((i) => i.path);
  const untracked = items.filter((i) => i.untracked).map((i) => i.path);
  run("Descartando", async () => {
    if (tracked.length) await viaStdin(["restore", "--worktree"], tracked);
    // git clean não aceita pathspec pelo stdin: vai em lotes para não estourar a linha de comando
    for (let i = 0; i < untracked.length; i += 100) await git(["clean", "-f", "--", ...untracked.slice(i, i + 100)]);
  });
}
async function discardAll() {
  const n = S.st.files.length;
  if (!(await confirmBox("Descartar TUDO?", `${n} arquivo(s): alterações, stage e arquivos novos serão perdidos.\nIsso não pode ser desfeito.`, "Descartar tudo"))) return;
  run("Descartando tudo", async () => { await git(["reset", "--hard", "-q"]); await git(["clean", "-fd"]); });
}

async function commit(push) {
  const sum = $("#cSum").value.trim(), desc = $("#cDesc").value.trim(), amend = $("#cAmend").checked;
  if (!sum) return toast("Escreva o resumo do commit", true);
  const staged = S.st.files.filter((x) => !x.conflict && !x.untracked && x.xy[0] !== ".");
  if (!staged.length && !amend) {
    if (!S.st.files.length) return toast("Nada para commitar", true);
    if (!(await confirmBox("Nada em stage", "Fazer stage de todas as alterações e commitar?", "Stage tudo e commitar", false))) return;
    if (!(await run("Stage tudo", () => git(["add", "-A"])))) return;
  }
  const ok = await (amend ? runUndo : run)(amend ? "Amend" : "Commit", () => git(["commit", ...(amend ? ["--amend"] : []), "-F", "-"], { stdin: sum + (desc ? "\n\n" + desc : "") + "\n" }));
  if (!ok) return;
  $("#cSum").value = ""; $("#cDesc").value = ""; $("#cAmend").checked = false; localStorage["msg:" + S.repo] = "";
  if (push) await doPush(amend);
}

// ---------- diff ----------
// path define a linguagem do realce; diffs com vários arquivos (stash) trocam a linguagem a cada "diff --git"
function renderDiff(el, d, opts = {}) {
  const { selectable = false, all = false, path = "" } = opts;
  el._redo = () => renderDiff(el, d, opts); // as opções do diff redesenham sem buscar de novo
  el._refetch = opts.refetch;
  const tools = `<div class="dtools">${[["split", "Lado a lado"], ["ws", "Ignorar espaços"], ["word", "Destacar palavras"]].map(([k, l]) => `<button class="sm tog ${DIFF[k] ? "on" : ""}" data-dopt="${k}">${l}</button>`).join("")}</div>`;
  if (d.binary) return (el.innerHTML = `<div class="note">Arquivo binário.</div>`);
  if (!d.hunks.length) return (el.innerHTML = tools + `<div class="note">${d.header.some((l) => l.startsWith("old mode")) ? "Só a permissão do arquivo mudou." : DIFF.ws ? "Só mudaram espaços em branco." : "Sem diferenças de conteúdo."}</div>`);
  const fileOf = (lines) => (lines.find((l) => l.startsWith("+++ b/")) || "").slice(6);
  let lang = langOf(path || fileOf(d.header));
  const hl = (t, span) => (span ? highlight(t.slice(0, span[0]), lang) + `<mark class="wd">${highlight(t.slice(span[0], span[1]), lang)}</mark>` + highlight(t.slice(span[1]), lang) : highlight(t, lang));
  const cell = (cls, hi, li, oo, on, t, span) => `<div class="ln ${cls} ${S.lineSel.has(hi + ":" + li) ? "sel" : ""}" data-k="${hi}:${li}"><span class="n">${oo}</span><span class="n">${on}</span><span class="t"><span class="sg">${cls === "add" ? "+" : cls === "del" ? "-" : " "}</span>${hl(t, span)}</span></div>`;
  const side = (cls, n, t, span) => `<div class="ln ${cls}"><span class="n">${n}</span><span class="t">${t == null ? "" : hl(t, span)}</span></div>`;
  let html = tools, count = 0;
  d.hunks.forEach((h, hi) => {
    const m = h.header.match(/@@ -(\d+)(?:,\d+)? \+(\d+)/) || [0, 1, 1];
    let o = +m[1], n = +m[2];
    html += `<div class="hunk ${DIFF.split ? "split" : ""}"><div class="hh"><span class="spacer">${esc(h.header)}</span>${selectable ? hunkButtons(hi) : ""}</div>`;
    const L = h.lines.map((l) => l.replace(/\r$/, ""));
    let li = 0;
    while (li < L.length && (all || count < DIFF_LIMIT)) {
      const l = L[li], c = l[0];
      if (l.startsWith("diff --git ")) { const f = l.split(" b/").pop(); lang = langOf(f); html += `<div class="fh">${esc(f)}</div>`; li++; continue; }
      if (c === "\\") { html += `<div class="ln meta"><span class="t">${esc(l)}</span></div>`; li++; continue; }
      if (c !== "-" && c !== "+") {
        html += DIFF.split ? `<div class="sbs">${side("ctx", o, l.slice(1))}${side("ctx", n, l.slice(1))}</div>` : cell("ctx", hi, li, o, n, l.slice(1));
        o++; n++; li++; count++; continue;
      }
      // bloco de linhas removidas seguido das adicionadas: pares lado a lado e destaque do trecho que mudou
      let j = li; while (j < L.length && L[j][0] === "-") j++;
      let k = j; while (k < L.length && L[k][0] === "+") k++;
      const dels = [], adds = [];
      for (let x = li; x < j; x++) dels.push(x);
      for (let x = j; x < k; x++) if (L[x][0] === "+") adds.push(x);
      const spans = dels.map((x, p) => {
        if (!DIFF.word || p >= adds.length) return null;
        const a = L[x].slice(1), b = L[adds[p]].slice(1), [s0, ea, eb] = changedSpan(a, b);
        // linha inteira mudou ou linhas iguais: sem destaque
        return (s0 === 0 && ea === a.length && eb === b.length) || (ea === s0 && eb === s0) ? null : [[s0, ea], [s0, eb]];
      });
      if (DIFF.split) {
        for (let p = 0; p < Math.max(dels.length, adds.length); p++) {
          const dl = dels[p], al = adds[p];
          html += `<div class="sbs">${dl != null ? side("del", o++, L[dl].slice(1), spans[p]?.[0]) : side("empty", "", null)}${al != null ? side("add", n++, L[al].slice(1), spans[p]?.[1]) : side("empty", "", null)}</div>`;
        }
      } else {
        dels.forEach((x, p) => (html += cell("del", hi, x, o++, "", L[x].slice(1), spans[p]?.[0])));
        adds.forEach((x, p) => (html += cell("add", hi, x, "", n++, L[x].slice(1), spans[p]?.[1])));
      }
      count += dels.length + adds.length;
      li = k;
    }
    html += "</div>";
  });
  if (!all && count >= DIFF_LIMIT) html += `<div class="note"><button id="showAll">Mostrar diff inteiro (${count}+ linhas)</button></div>`;
  el.innerHTML = html;
  $("#showAll", el)?.addEventListener("click", () => renderDiff(el, d, { ...opts, all: true }));
}
// botões das opções do diff: valem para todos os diffs do app
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-dopt]"); if (!b) return;
  const k = b.dataset.dopt, el = b.closest(".diff, #diffPane, #cDiff") || b.parentElement.parentElement;
  DIFF[k] = !DIFF[k];
  localStorage.diffOpts = JSON.stringify(DIFF);
  // ignorar espaços muda o que o git devolve: busca de novo; o resto só redesenha
  (k === "ws" || (k === "split" && el._refetch === showDiff)) && el._refetch ? el._refetch() : el._redo?.();
});

function hunkButtons(hi) {
  const a = S.sel.area;
  return a === "unstaged"
    ? `<button class="sm" data-h="${hi}" data-op="stage">Stage hunk</button><button class="sm" data-h="${hi}" data-op="discard">Descartar hunk</button>`
    : a === "staged" ? `<button class="sm" data-h="${hi}" data-op="unstage">Unstage hunk</button>` : "";
}

async function applyLines(keys, op) {
  const patch = partialPatch(S.diff, keys, op !== "stage");
  const args = { stage: ["--cached"], unstage: ["--cached", "--reverse"], discard: ["--reverse"] }[op];
  if (op === "discard" && !(await confirmBox("Descartar linhas?", "As linhas escolhidas voltam ao último commit/stage. Não dá para desfazer.", "Descartar"))) return;
  S.lineSel.clear();
  run({ stage: "Stage parcial", unstage: "Unstage parcial", discard: "Descartando linhas" }[op], () => git(["apply", ...args, "--recount", "--whitespace=nowarn", "-"], { stdin: patch }));
}

let diffSeq = 0;
async function showDiff() {
  const pane = $("#diffPane"), bar = $("#diffBar");
  if (!pane) return;
  if (!S.sel) { bar.innerHTML = ""; pane.innerHTML = `<div class="note">Selecione um arquivo.</div>`; return; }
  const it = $("#fileList")._items.find((x) => !x.h && x.path === S.sel.path && x.area === S.sel.area);
  if (!it) return;
  const seq = ++diffSeq;
  const paths = it.orig ? [it.orig, it.path] : [it.path];
  if (it.area === "conflict") return showConflict(it, pane, bar, () => seq === diffSeq);
  if (IMG.test(it.path)) {
    // stage: HEAD → index; fora do stage: index → arquivo no disco
    const staged = it.area === "staged", old = it.orig || it.path;
    const before = it.untracked || it.code === "A" ? null : staged ? `HEAD:${old}` : `:${old}`;
    const after = it.code === "D" ? null : staged ? `:${it.path}` : "file:" + S.repo + "\\" + norm(it.path);
    bar.innerHTML = `<span class="path mono" title="${esc(it.path)}">${pathHtml(it.path)}</span>`;
    return showImages(pane, before, after, it.path, () => seq === diffSeq);
  }
  let out;
  try {
    out = it.untracked
      ? await git(["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", it.path], { ok: [0, 1] })
      : await git(["diff", "--no-ext-diff", "-M", ...diffFlags(), ...(it.area === "staged" ? ["--cached"] : []), "--", ...paths]);
  } catch (e) { out = ""; toast(e.message, true); }
  if (seq !== diffSeq) return; // chegou um clique mais novo
  S.diff = parseDiff(out);
  // stage por linha só no diff unificado e sem "ignorar espaços" (o patch precisa bater com o arquivo de verdade)
  const canSel = !it.untracked && it.area !== "conflict", selectable = canSel && !DIFF.ws && !DIFF.split;
  const drawBar = () => {
    const n = S.lineSel.size;
    bar.innerHTML = `<span class="path mono" title="${esc(it.path)}">${pathHtml(it.path)}</span>
      ${n ? `<span class="dim">${n} linha(s)</span>${it.area === "unstaged" ? `<button class="sm" data-op="stage">Stage linhas</button><button class="sm" data-op="discard">Descartar linhas</button>` : `<button class="sm" data-op="unstage">Unstage linhas</button>`}<button class="sm" data-op="clear">Limpar</button>` : selectable ? `<span class="dim">clique nas linhas +/− para stage parcial</span>` : canSel ? `<span class="dim">stage por linha: desligue "Lado a lado" e "Ignorar espaços"</span>` : ""}`;
  };
  drawBar();
  renderDiff(pane, S.diff, { selectable, path: it.path, refetch: showDiff });
  let last = null;
  pane.onclick = (e) => {
    const b = e.target.closest("button[data-op]");
    if (b) { const hi = +b.dataset.h; return applyLines(new Set(S.diff.hunks[hi].lines.map((_, li) => hi + ":" + li)), b.dataset.op); }
    const ln = e.target.closest(".ln.add,.ln.del");
    if (!ln || !selectable || getSelection().toString()) return;
    const k = ln.dataset.k;
    const all = [...pane.querySelectorAll(".ln.add,.ln.del")];
    const targets = e.shiftKey && last ? all.slice(Math.min(all.indexOf(last), all.indexOf(ln)), Math.max(all.indexOf(last), all.indexOf(ln)) + 1) : [ln];
    const on = !S.lineSel.has(k);
    for (const t of targets) { t.classList.toggle("sel", on); on ? S.lineSel.add(t.dataset.k) : S.lineSel.delete(t.dataset.k); }
    last = ln;
    drawBar();
  };
  bar.onclick = (e) => {
    const op = e.target.dataset.op;
    if (op === "clear") { S.lineSel.clear(); pane.querySelectorAll(".sel").forEach((x) => x.classList.remove("sel")); drawBar(); }
    else if (op) applyLines(new Set(S.lineSel), op);
  };
}

// ---------- conflito: escolher bloco a bloco ----------
const conflictChoices = {}; // caminho → escolhas já feitas (sobrevivem ao refresh do watcher)
async function showConflict(it, pane, bar, current) {
  const abs = S.repo + "\\" + norm(it.path);
  const buf = await invoke("read_file", { path: abs }).catch(() => null);
  if (!current()) return;
  // fatal: arquivo fora de UTF-8 (ex.: Latin-1) não é regravado, senão os acentos se perdem; ignoreBOM mantém o BOM
  let text = null, notUtf8 = false;
  if (buf) try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(buf)); } catch { notUtf8 = true; }
  const ours = () => run("Usando a minha versão", async () => { await git(["checkout", "--ours", "--", it.path]); await git(["add", "--", it.path]); });
  const theirs = () => run("Usando a versão deles", async () => { await git(["checkout", "--theirs", "--", it.path]); await git(["add", "--", it.path]); });
  bar.innerHTML = `<span class="path mono">${pathHtml(it.path)}</span><span class="spacer"></span>
    <button class="sm" data-c="ours">Usar a minha inteira</button><button class="sm" data-c="theirs">Usar a deles inteira</button><button class="sm" data-c="code">VS Code</button>`;
  bar.onclick = (e) => {
    const c = e.target.dataset.c;
    if (c === "ours") ours();
    if (c === "theirs") theirs();
    if (c === "code") invoke("open_in", { app: "code", path: abs }).catch(toast);
  };
  if (text == null || text.includes("\0")) return (pane.innerHTML = `<div class="note">${notUtf8 ? "O arquivo não está em UTF-8: resolva no VS Code ou escolha" : text == null ? "Arquivo excluído de um dos lados. Escolha" : "Arquivo binário. Escolha"} a versão inteira nos botões acima.</div>`);
  const parts = parseConflicts(text), conflicts = parts.filter((x) => !x.text);
  if (!conflicts.length) {
    pane.innerHTML = `<div class="note">Nenhum marcador de conflito no arquivo. <button class="primary" id="cfDone">Marcar como resolvido</button></div>`;
    $("#cfDone").onclick = () => fileAction([it], "resolve");
    return;
  }
  const ch = (conflictChoices[it.path] ||= []);
  const lang = langOf(it.path);
  const code = (lines, cls) => lines.map((l) => `<div class="ln ${cls}"><span class="t">${highlight(l.replace(/\r$/, ""), lang) || " "}</span></div>`).join("") || `<div class="note">(vazio)</div>`;
  const ctx = (lines) => {
    const show = lines.length > 8 ? [...lines.slice(0, 3), null, ...lines.slice(-3)] : lines;
    return show.map((l) => (l == null ? `<div class="ln meta"><span class="t">⋯ ${lines.length - 6} linhas iguais</span></div>` : `<div class="ln ctx"><span class="t">${highlight(l.replace(/\r$/, ""), lang) || " "}</span></div>`)).join("");
  };
  const draw = () => {
    let k = 0;
    const done = ch.filter(Boolean).length;
    pane.innerHTML = `<div class="cfbar"><b>${done} de ${conflicts.length}</b> conflito(s) escolhido(s)<span class="spacer"></span>
      <button class="primary" id="cfSave" ${done < conflicts.length ? "disabled" : ""}>Salvar e marcar como resolvido</button></div>` + parts.map((p) => {
      if (p.text) return ctx(p.text);
      const i = k++, c = ch[i];
      const opt = (v, l) => `<button class="sm ${c === v ? "primary" : ""}" data-i="${i}" data-v="${v}">${l}</button>`;
      return `<div class="cf ${c ? "chosen" : ""}"><div class="cfh">Conflito ${i + 1}/${conflicts.length}<span class="spacer"></span>${opt("ours", "Minha")}${opt("theirs", "Deles")}${opt("both", "As duas")}${opt("both-rev", "As duas (deles antes)")}</div>
        <div class="cfcols"><div class="cfc ${c === "ours" || c?.startsWith("both") ? "pick" : c ? "drop" : ""}"><div class="cfl">Sua versão · ${esc(p.oursLabel || "HEAD")}</div>${code(p.ours, "del")}</div>
        <div class="cfc ${c === "theirs" || c?.startsWith("both") ? "pick" : c ? "drop" : ""}"><div class="cfl">Deles · ${esc(p.theirsLabel || "")}</div>${code(p.theirs, "add")}</div></div></div>`;
    }).join("");
  };
  draw();
  pane.onclick = async (e) => {
    const b = e.target.closest("[data-v]");
    if (b) { ch[+b.dataset.i] = b.dataset.v; const top = pane.scrollTop; draw(); pane.scrollTop = top; return; }
    if (e.target.id === "cfSave") {
      const ok = await run("Salvando resolução", async () => {
        await invoke("write_file", { path: abs, content: resolveConflicts(parts, ch) });
        await git(["add", "--", it.path]);
      });
      if (ok) delete conflictChoices[it.path];
    }
  };
}

// ---------- Histórico ----------
const LOG_FMT = "%H%x1f%P%x1f%an%x1f%at%x1f%D%x1f%ae%x1f%s%x1e";
const PAGE = 400;
let logLoading = false;

async function loadLog() {
  if (logLoading || S.logDone) return;
  logLoading = true;
  try {
    const args = ["log", "--topo-order", `--format=${LOG_FMT}`, `--skip=${S.log.length}`, `-n${PAGE}`];
    if (S.logAll) args.push("--all");
    const q = logSearch(S.logQuery); // autor:, arquivo:, desde:, ate: e texto da mensagem
    args.push(...q.args);
    if (q.paths.length) args.push("--", ...q.paths);
    const out = await git(args, { ok: [0, 128] }); // 128 = repo sem commits
    const rows = out.split("\x1e").map((r) => r.replace(/^\n/, "")).filter(Boolean).map((r) => {
      const [sha, parents, author, at, refs, email, subject] = r.split("\x1f");
      return { sha, parents: parents ? parents.split(" ") : [], author, at: +at, refs, email, subject };
    });
    if (!S.log.length) S.lanes = [];
    if (!S.logQuery) for (const c of rows) layoutLane(c);
    S.log.push(...rows);
    S.logDone = rows.length < PAGE;
  } finally { logLoading = false; }
}

// grafo: cada commit ganha a coluna onde era esperado e passa a esperar pelos pais
function layoutLane(c) {
  const lanes = S.lanes, before = lanes.slice();
  let col = lanes.indexOf(c.sha);
  if (col < 0) { col = lanes.indexOf(null); if (col < 0) col = lanes.length; }
  for (let i = 0; i < lanes.length; i++) if (lanes[i] === c.sha) lanes[i] = null;
  lanes[col] = c.parents[0] || null;
  for (const p of c.parents.slice(1)) if (!lanes.includes(p)) { const f = lanes.indexOf(null); f < 0 ? lanes.push(p) : (lanes[f] = p); }
  while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  c.g = { col, before, after: lanes.slice() };
}

const LANE_COLORS = ["#4f8cff", "#3fb950", "#d29922", "#f778ba", "#a371f7", "#39c5cf", "#f85149", "#e3b341"];
function graphSvg(c, h) {
  if (!c.g) return "";
  const { col, before, after } = c.g, W = 12, X = (i) => 8 + i * W, mid = h / 2;
  const width = X(Math.max(before.length, after.length, col + 1)) + 4;
  let s = "";
  const line = (x1, y1, x2, y2, i) => (s += `<path d="M${x1} ${y1} C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}" stroke="${LANE_COLORS[i % 8]}" stroke-width="2" fill="none"/>`);
  before.forEach((sha, i) => sha && line(X(i), 0, sha === c.sha ? X(col) : X(i), mid, sha === c.sha ? col : i));
  after.forEach((sha, i) => sha && line(c.parents.includes(sha) && before[i] !== sha ? X(col) : X(i), mid, X(i), h, i));
  s += `<circle cx="${X(col)}" cy="${mid}" r="4" fill="${LANE_COLORS[col % 8]}" stroke="#15171c" stroke-width="1.5"/>`;
  return `<svg class="graph" width="${width}" height="${h}">${s}</svg>`;
}

function refChips(refs) {
  if (!refs) return "";
  return refs.split(", ").map((r) => {
    if (r.startsWith("HEAD -> ")) return `<span class="ref head">${esc(r.slice(8))}</span>`;
    if (r.startsWith("tag: ")) return `<span class="ref tag">${esc(r.slice(5))}</span>`;
    if (r === "HEAD") return `<span class="ref head">HEAD</span>`;
    return `<span class="ref ${S.remotes.some((x) => r.startsWith(x + "/")) ? "remote" : ""}">${esc(r)}</span>`;
  }).join("");
}

async function viewHistory() {
  const v = $("#view");
  if (S.logStale) { S.log = []; S.logDone = false; S.logStale = false; }
  if (!$("#logList", v)) {
    v.innerHTML = `<div class="col" id="histLeft">
        <div class="bar"><input id="logQ" placeholder="Buscar (Enter): texto  autor:  arquivo:  desde:7d  ate:01/12/26" spellcheck="false"
          title="Termos combinados (todos precisam bater):&#10;texto solto: procura na mensagem&#10;autor:rafael&#10;arquivo:cdn/icons (caminho ou pasta)&#10;desde:7d / 2s / 3m / 1a ou desde:01/12/26&#10;ate:15/12/26&#10;Esc limpa" />
          <label class="dim"><input type="checkbox" id="logAll" /> Todas as branches</label></div>
        <div id="pendBar"></div>
        <div id="logList" class="vlist"></div></div>
      <div class="gutter" data-axis="x" data-var="--hist-w" data-min="300" data-max="1600"></div>
      <div class="col grow" id="commitPane"><div class="note">Selecione um commit.</div></div>`;
    $("#logQ").value = S.logQuery; $("#logAll").checked = S.logAll;
    $("#logQ").onkeydown = (e) => {
      if (e.key === "Escape" && e.target.value) { e.stopPropagation(); e.target.value = ""; }
      if (e.key === "Enter" || (e.key === "Escape" && S.logQuery)) { S.logQuery = e.target.value.trim(); S.log = []; S.logDone = false; viewHistory(); }
    };
    $("#logAll").onchange = (e) => { S.logAll = e.target.checked; S.log = []; S.logDone = false; viewHistory(); };
    const list = $("#logList");
    list.onclick = (e) => { const c = S.log[e.target.closest(".vrow")?.dataset.i]; if (c) { S.commit = c; drawLog(); showCommit(c); } };
    list.oncontextmenu = (e) => { const c = S.log[e.target.closest(".vrow")?.dataset.i]; if (c) commitMenu(e, c); };
  }
  if (!S.log.length) { S.remotes = (await git(["remote"])).split("\n").filter(Boolean); await loadLog(); }
  drawLog();
}

function drawLog() {
  const list = $("#logList");
  if (!list) return;
  const pend = new Set(S.pending.map((p) => p.sha));
  const pb = $("#pendBar");
  pb.innerHTML = S.pending.length ? `<div class="pend-bar"><b>↑ ${S.pending.length} commit(s) não enviado(s)</b><span class="dim">para ${esc(S.st.upstream || "o remoto (branch não publicada)")}</span><span class="spacer"></span>
    <button class="sm" data-p="undo">Desfazer último commit</button><button class="sm primary" data-p="push">Push</button></div>` : "";
  pb.onclick = (e) => {
    const p = e.target.dataset.p;
    if (p === "push") doPush();
    if (p === "undo") undoCommit(S.pending[0]);
  };
  if (!S.log.length) { list.innerHTML = `<div class="empty">Sem commits.</div>`; return; }
  const row = (c) => `${graphSvg(c, LOG_H)}<div class="cbody">
      <div class="cl1">${pend.has(c.sha) ? `<span class="ref pend" title="Ainda não enviado ao remoto">↑ não enviado</span>` : ""}${refChips(c.refs)}<span class="cmsg">${esc(c.subject)}</span></div>
      <div class="cfoot">${avatar(c)}<b>${esc(c.author)}</b> · ${ago(c.at)} · ${fmtDate(c.at)}</div></div>`;
  row.cls = (c) => (S.commit?.sha === c.sha ? "on" : pend.has(c.sha) ? "pending" : "");
  resolveAvatars(S.log);
  vlist(list, S.log, LOG_H, row, () => { if (!S.logDone && !logLoading) loadLog().then(drawLog); });
}

async function showCommit(c) {
  const pane = $("#commitPane");
  const parent = c.parents[0] || EMPTY_TREE;
  const [body, files] = await Promise.all([
    git(["show", "-s", "--format=%B%x00%an <%ae>%x00%ad", "--date=format:%d/%m/%Y %H:%M", c.sha]),
    git(["diff-tree", "-r", "-z", "--name-status", "-M", "--no-commit-id", parent, c.sha]),
  ]);
  if (S.commit !== c) return;
  const [msg, who, when] = body.split("\0");
  const parts = files.split("\0").filter(Boolean), fl = [];
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i][0];
    if (s === "R" || s === "C") { fl.push({ s, orig: parts[i + 1], path: parts[i + 2] }); i += 2; }
    else fl.push({ s, path: parts[++i] });
  }
  pane.innerHTML = `<div class="detail"><h3>${esc(c.subject)}</h3><pre>${esc(msg.trim().split("\n").slice(1).join("\n").trim())}</pre>
      <div class="dim">${esc(who)} · ${esc(when)} · <span class="mono" style="cursor:pointer" id="copySha" title="Copiar">${c.sha.slice(0, 10)}</span>${c.parents.length > 1 ? " · merge" : ""}</div></div>
    <div class="split-v"><div class="files-mini" tabindex="0" title="↑ ↓ para navegar">${fl.map((f, i) => `<div class="vrow" data-f="${i}"><span class="st st-${f.s}">${f.s}</span><span class="path">${pathHtml(f.path)}</span></div>`).join("")}</div>
    <div class="diff" id="cDiff"><div class="note">Nenhum arquivo neste commit.</div></div></div>`;
  $("#copySha").onclick = () => { navigator.clipboard.writeText(c.sha); toast("SHA copiado"); };
  const box = $(".files-mini", pane);
  let seq = 0;
  const pick = async (i) => {
    const r = box.querySelector(`[data-f="${i}"]`); if (!r) return;
    box.querySelectorAll(".on").forEach((x) => x.classList.remove("on")); r.classList.add("on");
    r.scrollIntoView({ block: "nearest" });
    box.dataset.cur = i;
    const f = fl[i], my = ++seq, el = $("#cDiff");
    if (IMG.test(f.path)) {
      // antes: o arquivo no pai (com o nome antigo se foi renomeado); depois: no commit
      const before = f.s !== "A" && c.parents[0] ? `${c.parents[0]}:${f.orig || f.path}` : null;
      const after = f.s !== "D" ? `${c.sha}:${f.path}` : null;
      return showImages(el, before, after, f.path, () => my === seq);
    }
    const out = await git(["diff", "--no-ext-diff", "-M", ...diffFlags(), parent, c.sha, "--", ...(f.orig ? [f.orig, f.path] : [f.path])]);
    if (my !== seq || S.commit !== c) return;
    S.lineSel.clear();
    renderDiff(el, parseDiff(out), { path: f.path, refetch: () => pick(i) });
  };
  box.onclick = (e) => { const r = e.target.closest("[data-f]"); if (r) pick(+r.dataset.f); };
  box.oncontextmenu = (e) => {
    const f = fl[e.target.closest("[data-f]")?.dataset.f]; if (!f) return;
    menu(e, [
      { label: "Histórico do arquivo", fn: () => fileHistory(f.path, c.sha) },
      f.s !== "D" && { label: "Blame nesta versão", fn: () => blameView(f.path, c.sha) },
      { label: "Copiar caminho", fn: () => navigator.clipboard.writeText(f.path) },
    ]);
  };
  box.onkeydown = (e) => {
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (!d) return;
    e.preventDefault();
    pick(Math.max(0, Math.min(fl.length - 1, +(box.dataset.cur ?? -1) + d)));
  };
  if (fl.length) pick(0);
}

// ---------- histórico do arquivo e blame ----------
async function fileHistory(path, selectSha = null) {
  const out = await git(["log", "--follow", "-M", "--name-status", `--format=%x1e%H%x1f%an%x1f%ae%x1f%at%x1f%s`, "--", path]);
  const list = out.split("\x1e").filter((x) => x.trim()).map((rec) => {
    const [head, ...rest] = rec.split("\n");
    const [sha, author, email, at, subject] = head.split("\x1f");
    const st = rest.find((l) => /^[A-Z]\d*\t/.test(l))?.split("\t") || [];
    return { sha, author, email, at: +at, subject, s: st[0]?.[0] || "M", path: st[2] || st[1] || path, orig: st[2] ? st[1] : null };
  });
  const p = panel(`Histórico de ${path}`, `<div class="pcols">
      <div class="pside"><div class="bar"><span class="dim">${list.length} commit(s)</span><span class="spacer"></span><button class="sm" id="fhBlame">Blame</button></div><div class="plist" id="fhList">${list.map((c, i) => `<div class="prow" data-i="${i}">
        <div class="cl1"><span class="st st-${c.s}">${c.s}</span><span class="cmsg">${esc(c.subject)}</span></div>
        <div class="cfoot">${avatar(c)}<b>${esc(c.author)}</b> · ${ago(c.at)} · ${fmtDate(c.at)} · <span class="mono">${c.sha.slice(0, 7)}</span></div></div>`).join("")}</div></div>
      <div class="diff pmain" id="fhDiff"><div class="note">Selecione um commit.</div></div></div>`);
  resolveAvatars(list);
  $("#fhBlame", p).onclick = () => blameView(path);
  let seq = 0;
  const pick = navList($("#fhList", p), list.length, async (i) => {
    const c = list[i], my = ++seq, el = $("#fhDiff", p);
    if (IMG.test(c.path)) return showImages(el, c.s !== "A" ? `${c.sha}^:${c.orig || c.path}` : null, c.s !== "D" ? `${c.sha}:${c.path}` : null, c.path, () => my === seq);
    const d = await git(["show", "--format=", "--no-ext-diff", "-M", ...diffFlags(), c.sha, "--", ...(c.orig ? [c.orig, c.path] : [c.path])]).catch((e) => e.message);
    if (my === seq) renderDiff(el, parseDiff(d), { path: c.path, refetch: () => pick(i) });
  });
  pick(Math.max(0, list.findIndex((c) => c.sha === selectSha)));
  $("#fhList", p).focus();
}

async function blameView(path, rev = null) {
  const out = await git(["blame", "--porcelain", ...(rev ? [rev] : []), "--", path]).catch((e) => { toast(e.message, true); return null; });
  if (out == null) return;
  const { info, lines } = parseBlame(out), lang = langOf(path);
  let html = "", prev = null;
  for (const l of lines) {
    const c = info[l.sha], first = l.sha !== prev;
    prev = l.sha;
    const who = first ? `<span class="bw" data-sha="${l.sha}" title="${esc(c.summary || "")}">${l.sha.startsWith("0000000") ? "<i>não commitado</i>" : `<b>${esc(c.author)}</b> ${fmtDate(c.at)} <span class="dim">${esc(c.summary || "")}</span>`}</span>` : "";
    html += `<div class="bl ${first ? "bfirst" : ""}"><span class="bg">${who}</span><span class="n">${l.n}</span><span class="t">${highlight(l.text.replace(/\r$/, ""), lang)}</span></div>`;
  }
  const p = panel(`Blame de ${path}${rev ? " em " + rev.slice(0, 7) : ""}`, `<div class="blame diff">${html || `<div class="note">Arquivo vazio.</div>`}</div>`);
  $(".blame", p).onclick = (e) => { const s = e.target.closest("[data-sha]")?.dataset.sha; if (s && !s.startsWith("0000000")) fileHistory(path, s); };
}

// ---------- preview de imagem (antes × depois) ----------
const IMG = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i;
const MIME = { svg: "image/svg+xml", jpg: "image/jpeg", ico: "image/x-icon" };
let blobUrls = [];
async function showImages(el, before, after, path, current) {
  const ext = path.split(".").pop().toLowerCase(), type = MIME[ext] || "image/" + ext;
  const load = (spec) => spec && (spec.startsWith("file:") ? invoke("read_file", { path: spec.slice(5) }) : invoke("blob", { cwd: S.repo, spec })).then((b) => new Blob([new Uint8Array(b)], { type })).catch(() => null);
  const [a, b] = await Promise.all([load(before), load(after)]);
  if (!current()) return;
  blobUrls.forEach(URL.revokeObjectURL);
  blobUrls = [];
  const kb = (n) => (n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB");
  const card = (blob, cls, label) => {
    if (!blob) return "";
    const u = URL.createObjectURL(blob); blobUrls.push(u);
    return `<figure class="imgc ${cls}"><figcaption>${label} · ${kb(blob.size)} · <span class="dim dims">…</span></figcaption><div class="chk"><img src="${u}" alt=""></div></figure>`;
  };
  const both = a && b, mode = both ? localStorage.imgMode || "side" : "side";
  const modes = both ? `<div class="imgmodes">${Object.entries({ side: "Lado a lado", swipe: "Deslizar", onion: "Sobrepor" }).map(([k, l]) => `<button class="sm tog ${mode === k ? "on" : ""}" data-im="${k}">${l}</button>`).join("")}</div>` : "";
  let body;
  if (mode === "side" || !both) body = `<div class="imgcmp">${both ? card(a, "old", "Antes") + card(b, "new", "Depois") : a ? card(a, "old", "Removida") : b ? card(b, "new", "Adicionada") : `<div class="note">Não foi possível ler a imagem.</div>`}</div>`;
  else {
    // as duas imagens empilhadas: "Deslizar" corta a nova na posição do controle; "Sobrepor" muda a transparência dela
    const ua = URL.createObjectURL(a), ub = URL.createObjectURL(b); blobUrls.push(ua, ub);
    body = `<div class="imgcmp col1"><div class="imgcap"><span class="bad">Antes · ${kb(a.size)}</span><span class="spacer"></span><span class="ok">Depois · ${kb(b.size)}</span></div>
      <div class="chk"><div class="imgstack ${mode}" style="--v:50%;--o:.5"><img src="${ua}" alt=""><img class="top" src="${ub}" alt=""></div></div>
      <input type="range" class="imgslider" min="0" max="100" value="50" title="${mode === "swipe" ? "Arraste para revelar a nova" : "Transparência da nova"}"></div>`;
  }
  el.innerHTML = modes + body;
  el.querySelectorAll("figure img").forEach((img) => (img.onload = () => (img.closest("figure").querySelector(".dims").textContent = `${img.naturalWidth}×${img.naturalHeight}`)));
  const st = $(".imgstack", el), sl = $(".imgslider", el);
  if (sl) sl.oninput = () => { st.style.setProperty("--v", sl.value + "%"); st.style.setProperty("--o", sl.value / 100); };
  el.onclick = (e) => { const m = e.target.dataset.im; if (m) { localStorage.imgMode = m; showImages(el, before, after, path, current); } };
}

// ---------- autor: foto do GitHub ----------
const LOG_H = 44;
const fmtDate = (ts) => { const d = new Date(ts * 1000), p = (n) => String(n).padStart(2, "0"); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const AV = JSON.parse(localStorage.avatars || "{}"); // e-mail → url ("" = sem foto)
function avatar(c) {
  const u = AV[c.email.toLowerCase()];
  if (u) return `<img class="av" src="${esc(u)}" alt="" loading="lazy">`;
  let h = 0; for (const ch of c.author) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return `<span class="av" style="background:${LANE_COLORS[Math.abs(h) % 8]}">${esc((c.author.trim()[0] || "?").toUpperCase())}</span>`;
}
let avBusy = false;
const avTried = new Set();
async function resolveAvatars(log) {
  if (avBusy) return;
  const todo = new Map();
  for (const c of log) { const e = c.email.toLowerCase(); if (!(e in AV) && !avTried.has(e) && !todo.has(e)) todo.set(e, c.sha); }
  if (!todo.size) return;
  avBusy = true;
  let slug;
  try {
    for (const [e, sha] of todo) {
      avTried.add(e);
      const id = e.match(/^(\d+)\+[^@]+@users\.noreply\.github\.com$/)?.[1];
      const login = !id && e.match(/^([^@+]+)@users\.noreply\.github\.com$/)?.[1];
      if (id) AV[e] = `https://avatars.githubusercontent.com/u/${id}?s=40`;
      else if (login) AV[e] = `https://github.com/${login}.png?size=40`;
      else {
        // e-mail comum: o GitHub diz de quem é o commit (uma consulta por autor, guardada para sempre)
        slug ??= ghSlug(await git(["remote", "get-url", "origin"]).catch(() => "")) || "";
        if (!slug) continue;
        const r = await invoke("gh", { args: ["api", `repos/${slug}/commits/${sha}`, "--jq", '.author.avatar_url // ""'] }).catch(() => null);
        if (!r || r.code) continue; // sem gh/sem rede: tenta de novo na próxima abertura
        AV[e] = r.stdout.trim() ? r.stdout.trim() + "&s=40" : "";
      }
    }
  } finally {
    avBusy = false;
    localStorage.avatars = JSON.stringify(AV);
  }
  drawLog();
}

function commitMenu(e, c) {
  const short = c.sha.slice(0, 8);
  const pending = S.pending.some((p) => p.sha === c.sha);
  menu(e, [
    pending && { label: "Desfazer commit (alterações voltam para o stage)", fn: () => undoCommit(c) },
    pending && "-",
    { label: "Copiar SHA", fn: () => navigator.clipboard.writeText(c.sha) },
    { label: "Criar branch aqui…", fn: async () => { const n = await ask("Nova branch em " + short, "Nome"); if (n) run("Criando branch", () => git(["switch", "-c", n, c.sha])); } },
    { label: "Criar tag aqui…", fn: () => createTag(c.sha) },
    { label: "Checkout (detached)", fn: () => checkout(c.sha, ["--detach"]) },
    "-",
    { label: "Rebase interativo a partir daqui…", fn: () => interactiveRebase(c) },
    { label: "Cherry-pick na branch atual", fn: () => runUndo("Cherry-pick", () => git(["cherry-pick", c.sha])) },
    { label: "Reverter este commit", fn: () => runUndo("Revert", () => git(["revert", "--no-edit", c.sha])) },
    "-",
    { label: "Reset soft até aqui (mantém tudo em stage)", fn: () => reset("soft", c) },
    { label: "Reset mixed até aqui (mantém alterações)", fn: () => reset("mixed", c) },
    { label: "Reset hard até aqui (APAGA alterações)", danger: true, fn: () => reset("hard", c) },
    "-",
    { label: "Abrir no GitHub", fn: async () => { const u = await webUrl(); if (u) T.opener.openUrl(`${u}/commit/${c.sha}`); } },
  ]);
}
// desfaz um commit não enviado; os mais novos que ele (também não enviados) vão junto
async function undoCommit(c) {
  const n = S.pending.findIndex((p) => p.sha === c.sha) + 1;
  if (!n) return;
  const text = n === 1
    ? `"${c.subject}" é desfeito. As alterações dele voltam para o stage, nada se perde.`
    : `Para desfazer "${c.subject}", os ${n} commits não enviados a partir dele são desfeitos juntos. As alterações de todos voltam para o stage, nada se perde.`;
  if (!(await confirmBox("Desfazer commit?", text, "Desfazer", false))) return;
  runUndo("Desfazendo commit", () => git(["reset", "--soft", c.sha + "~1"]));
}

async function reset(mode, c) {
  if (mode !== "soft" && !(await confirmBox(`Reset ${mode}?`, `A branch ${S.st.head} vai apontar para ${c.sha.slice(0, 8)} "${c.subject}".${mode === "hard" ? "\nAlterações não commitadas serão PERDIDAS." : ""}`, "Reset"))) return;
  runUndo("Reset " + mode, () => git(["reset", "--" + mode, c.sha]));
}

// ---------- Branches & Tags ----------
async function viewBranches() {
  const v = $("#view");
  const seq = renderSeq;
  const out = await git(["for-each-ref", "--sort=-committerdate", "--format=%(refname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(HEAD)%1f%(subject)", "refs/heads", "refs/remotes", "refs/tags"]);
  if (seq !== renderSeq) return;
  const refs = out.split("\n").filter(Boolean).map((l) => {
    const [ref, up, track, at, head, subject] = l.split("\x1f");
    return { ref, up, track, at: +at, head: head === "*", subject };
  }).filter((r) => !r.ref.endsWith("/HEAD"));
  const local = refs.filter((r) => r.ref.startsWith("refs/heads/")).map((r) => ({ ...r, name: r.ref.slice(11), kind: "local" }));
  const remote = refs.filter((r) => r.ref.startsWith("refs/remotes/")).map((r) => ({ ...r, name: r.ref.slice(13), kind: "remote" }));
  const tags = refs.filter((r) => r.ref.startsWith("refs/tags/")).map((r) => ({ ...r, name: r.ref.slice(10), kind: "tag" }));
  const q = $("#brQ")?.value || "";
  v.innerHTML = `<div class="col grow"><div class="bar"><input id="brQ" placeholder="Filtrar branches e tags" spellcheck="false" />
      <button id="newBr" class="primary">Nova branch</button><button id="newTag">Nova tag</button><button id="pushTags">Push tags</button></div>
    <div class="list" id="brList"></div></div>`;
  const all = [...local, ...remote, ...tags];
  const draw = () => {
    const f = $("#brQ").value.toLowerCase();
    const sec = (title, list) => {
      list = list.filter((r) => r.name.toLowerCase().includes(f));
      return list.length ? `<div class="section">${title} · ${list.length}</div>` + list.map((r) => `<div class="item" data-ref="${esc(r.ref)}">
        <span class="name ${r.head ? "cur" : ""}">${esc(r.name)}</span>
        ${r.up ? `<span class="dim mono">→ ${esc(r.up)}</span>` : ""}${r.track ? `<span class="ref">${esc(r.track.replace("ahead", "↑").replace("behind", "↓").replace(/[[\]]/g, ""))}</span>` : ""}
        <span class="grow dim">${esc(r.subject)}</span><span class="when">${ago(r.at)}</span></div>`).join("") : "";
    };
    $("#brList").innerHTML = sec("Locais", local) + sec("Remotas", remote) + sec("Tags", tags) || `<div class="empty">Nada encontrado.</div>`;
  };
  $("#brQ").value = q; draw();
  $("#brQ").oninput = draw;
  $("#newBr").onclick = () => newBranch();
  $("#newTag").onclick = () => createTag("HEAD");
  $("#pushTags").onclick = () => run("Push tags", () => git(["push", "--tags"]));
  const find = (e) => all.find((r) => r.ref === e.target.closest(".item")?.dataset.ref);
  $("#brList").ondblclick = (e) => { const r = find(e); if (r) branchDefault(r); };
  $("#brList").onclick = $("#brList").oncontextmenu = (e) => { const r = find(e); if (r) branchMenu(e, r); };
}

function branchDefault(r) {
  if (r.kind === "local") return checkout(r.name);
  if (r.kind === "remote") return checkoutRemote(r.name);
  return checkout(r.name, ["--detach"]);
}
async function checkoutRemote(name) {
  const local = name.split("/").slice(1).join("/");
  const exists = (await git(["branch", "--list", local])).trim();
  return exists ? checkout(local) : checkout(local, ["--track", name], true);
}

function branchMenu(e, r) {
  const cur = S.st.head;
  const items = [{ label: r.kind === "local" ? "Checkout" : r.kind === "remote" ? "Checkout (cria branch local)" : "Checkout (detached)", fn: () => branchDefault(r) }];
  if (!r.head) items.push(
    { label: `Merge ${r.name} → ${cur}`, fn: () => runUndo("Merge", () => git(["merge", "--no-edit", r.name])) },
    r.kind !== "tag" && { label: `Rebase ${cur} em ${r.name}`, fn: async () => { if (await confirmBox("Rebase?", `Reescreve os commits de ${cur} em cima de ${r.name}.`, "Rebase", false)) runUndo("Rebase", () => git(["rebase", r.name])); } },
    { label: `Comparar com ${cur}…`, fn: () => compareBranches(cur, r.name) },
  );
  if (r.kind === "local") items.push(
    { label: "Nova branch a partir desta…", fn: () => newBranch(r.name) },
    { label: "Renomear…", fn: async () => { const n = await ask("Renomear " + r.name, "Novo nome", r.name); if (n && n !== r.name) run("Renomeando", () => git(["branch", "-m", r.name, n])); } },
    { label: "Push", fn: () => run("Push " + r.name, () => git(["push", "-u", S.remotes[0] || "origin", r.name])) },
    { label: "Criar Pull Request no GitHub", fn: () => openPR(r.name) },
    "-",
    !r.head && { label: "Excluir branch…", danger: true, fn: () => deleteBranch(r) },
  );
  if (r.kind === "remote") items.push("-", { label: "Excluir branch remota…", danger: true, fn: async () => {
    const [rem, ...b] = r.name.split("/");
    if (await confirmBox("Excluir no servidor?", `git push ${rem} --delete ${b.join("/")}`, "Excluir")) run("Excluindo remota", () => git(["push", rem, "--delete", b.join("/")]));
  } });
  if (r.kind === "tag") items.push(
    { label: "Push tag", fn: () => run("Push tag", () => git(["push", S.remotes[0] || "origin", "refs/tags/" + r.name])) },
    "-",
    { label: "Excluir tag (local)", danger: true, fn: () => run("Excluindo tag", () => git(["tag", "-d", r.name])) },
  );
  menu(e, items);
}

async function deleteBranch(r) {
  if (!(await confirmBox("Excluir branch?", r.name, "Excluir"))) return;
  try { await git(["branch", "-d", r.name]); refresh(true); }
  catch (e) {
    if (await confirmBox("Branch não mergeada", `${e.message}\n\nExcluir mesmo assim? Os commits dela podem se perder.`, "Forçar exclusão")) run("Excluindo", () => git(["branch", "-D", r.name]));
  }
}

async function newBranch(from = null) {
  const r = await dialog({ title: "Nova branch" + (from ? ` a partir de ${from}` : ""), fields: [{ name: "n", label: "Nome", ph: "feat/minha-feature" }, { name: "co", label: "Fazer checkout", type: "check", value: true }], buttons: [{ id: "ok", label: "Criar" }] });
  if (!r?.n) return;
  run("Criando branch", () => git(r.co ? ["switch", "-c", r.n, ...(from ? [from] : [])] : ["branch", r.n, ...(from ? [from] : [])]));
}
async function createTag(target) {
  const r = await dialog({ title: "Nova tag", fields: [{ name: "n", label: "Nome", ph: "v1.0.0" }, { name: "m", label: "Mensagem (opcional, cria tag anotada)" }, { name: "p", label: "Fazer push da tag", type: "check" }], buttons: [{ id: "ok", label: "Criar" }] });
  if (!r?.n) return;
  run("Criando tag", async () => {
    await git(r.m ? ["tag", "-a", r.n, "-m", r.m, target] : ["tag", r.n, target]);
    if (r.p) await git(["push", S.remotes[0] || "origin", "refs/tags/" + r.n]);
  });
}

// checkout com saída para alterações locais que bloqueiam a troca
async function checkout(target, extra = [], create = false) {
  const args = create ? ["switch", "-c", target, ...extra] : ["switch", ...extra, target];
  if (extra.includes("--detach")) args.splice(0, args.length, "switch", "--detach", target);
  try { await git(args); setStatus("Checkout " + target + " ✓"); refresh(true); }
  catch (e) {
    if (!/overwritten|commit your changes|stash them/i.test(e.message)) return toast(e.message, true);
    const r = await dialog({ title: "Você tem alterações locais", text: `Elas impedem trocar para ${target}.`, buttons: [{ id: "leave", label: "Deixar no stash" }, { id: "bring", label: "Levar para a outra branch" }] });
    if (!r) return;
    run("Trocando de branch", async () => {
      await git(["stash", "push", "-u", "-m", `BLZR: alterações de ${S.st.head}`]);
      await git(args);
      if (r._b === "bring") await git(["stash", "pop"]);
    });
  }
}

// ---------- Stash ----------
async function newStash() {
  const r = await dialog({ title: "Novo stash", fields: [{ name: "m", label: "Mensagem" }, { name: "u", label: "Incluir arquivos novos (untracked)", type: "check", value: true }, { name: "s", label: "Só o que está em stage", type: "check" }], buttons: [{ id: "ok", label: "Guardar" }] });
  if (r) run("Stash", () => git(["stash", "push", ...(r.u ? ["-u"] : []), ...(r.s ? ["--staged"] : []), ...(r.m ? ["-m", r.m] : [])]));
}
async function viewStash() {
  const seq = renderSeq;
  const out = await git(["stash", "list", "--format=%gd%x1f%s%x1f%ct"]);
  if (seq !== renderSeq) return;
  const list = out.split("\n").filter(Boolean).map((l) => { const [ref, msg, at] = l.split("\x1f"); return { ref, msg, at: +at }; });
  $("#view").innerHTML = `<div class="col left"><div class="bar"><button id="newStash" class="primary">Novo stash</button><span class="dim">${list.length} stash(es)</span></div>
      <div class="list" id="stList">${list.map((s, i) => `<div class="item" data-i="${i}"><span class="mono dim">${esc(s.ref)}</span><span class="grow">${esc(s.msg)}</span><span class="when">${ago(s.at)}</span></div>`).join("") || `<div class="empty">Nenhum stash.</div>`}</div></div>
    <div class="gutter" data-axis="x" data-var="--left-w" data-min="220" data-max="1400"></div>
    <div class="col grow"><div class="bar" id="stBar"></div><div class="diff" id="stDiff"><div class="note">Selecione um stash.</div></div></div>`;
  $("#newStash").onclick = newStash;
  $("#stList").onclick = async (e) => {
    const el = e.target.closest(".item"); if (!el) return;
    const s = list[el.dataset.i];
    $("#stList").querySelectorAll(".on").forEach((x) => x.classList.remove("on")); el.classList.add("on");
    $("#stBar").innerHTML = `<span class="mono grow">${esc(s.ref)}</span><button data-o="apply">Aplicar</button><button data-o="pop" class="primary">Aplicar e remover (pop)</button><button data-o="branch">Criar branch</button><button data-o="drop" class="danger">Descartar</button>`;
    $("#stBar").onclick = async (ev) => {
      const o = ev.target.dataset.o; if (!o) return;
      if (o === "drop" && !(await confirmBox("Descartar stash?", s.msg, "Descartar"))) return;
      if (o === "branch") { const n = await ask("Branch a partir do stash", "Nome"); if (n) run("Criando branch", () => git(["stash", "branch", n, s.ref])); return; }
      run({ apply: "Aplicando stash", pop: "Pop", drop: "Descartando stash" }[o], () => git(["stash", o, s.ref]));
    };
    S.lineSel.clear();
    renderDiff($("#stDiff"), parseDiff(await git(["stash", "show", "-p", "-u", "--no-ext-diff", ...diffFlags(), s.ref])));
  };
}

// ---------- Worktrees ----------
async function viewWorktrees() {
  const seq = renderSeq;
  const out = await git(["worktree", "list", "--porcelain"]);
  if (seq !== renderSeq) return;
  const wts = out.trim().split("\n\n").filter(Boolean).map((b) => {
    const w = {};
    for (const l of b.split("\n")) { const [k, ...v] = l.split(" "); w[k] = v.join(" ") || true; }
    return { path: norm(w.worktree), branch: w.branch ? w.branch.replace("refs/heads/", "") : w.detached ? "(detached)" : "", head: w.HEAD, locked: w.locked, prunable: w.prunable, bare: w.bare };
  });
  $("#view").innerHTML = `<div class="col grow"><div class="bar"><button id="newWt" class="primary">Nova worktree</button><button id="pruneWt">Limpar órfãs (prune)</button></div>
    <div class="list" id="wtList">${wts.map((w, i) => `<div class="item" data-i="${i}"><span class="name ${norm(w.path).toLowerCase() === S.repo.toLowerCase() ? "cur" : ""}">${esc(w.branch || "bare")}</span>
      <span class="grow dim">${esc(w.path)}</span>${w.locked ? `<span class="ref tag">locked</span>` : ""}${w.prunable ? `<span class="ref">órfã</span>` : ""}<span class="mono dim">${(w.head || "").slice(0, 8)}</span></div>`).join("")}</div></div>`;
  $("#pruneWt").onclick = () => run("Prune", () => git(["worktree", "prune", "-v"]));
  $("#newWt").onclick = async () => {
    const r = await dialog({ title: "Nova worktree", fields: [
      { name: "b", label: "Branch (nova ou existente)", ph: "feat/x" },
      { name: "p", label: "Pasta", value: S.repo + "-wt\\" },
      { name: "base", label: "Base para branch nova", value: S.st.head },
    ], buttons: [{ id: "ok", label: "Criar" }] });
    if (!r?.b || !r.p) return;
    const path = r.p.endsWith("\\") ? r.p + r.b.replace(/[\\/]/g, "-") : r.p;
    const exists = (await git(["branch", "--list", r.b])).trim();
    const ok = await run("Criando worktree", () => git(exists ? ["worktree", "add", path, r.b] : ["worktree", "add", "-b", r.b, path, r.base]));
    if (ok && (await confirmBox("Worktree criada", path + "\n\nAbrir no BLZR Git?", "Abrir", false))) addRepo(path);
  };
  $("#wtList").onclick = $("#wtList").oncontextmenu = (e) => {
    const w = wts[e.target.closest(".item")?.dataset.i]; if (!w) return;
    const isMain = w === wts[0];
    menu(e, [
      { label: "Abrir no BLZR Git", fn: () => addRepo(w.path) },
      { label: "Abrir no VS Code", fn: () => invoke("open_in", { app: "code", path: w.path }).catch(toast) },
      { label: "Abrir no Explorer", fn: () => T.opener.openPath(w.path) },
      { label: "Abrir terminal aqui", fn: () => invoke("open_in", { app: "terminal", path: w.path }).catch(toast) },
      { label: "Copiar caminho", fn: () => navigator.clipboard.writeText(w.path) },
      !isMain && "-",
      !isMain && { label: w.locked ? "Destravar" : "Travar", fn: () => run("Worktree", () => git(["worktree", w.locked ? "unlock" : "lock", w.path])) },
      !isMain && { label: "Remover worktree…", danger: true, fn: () => removeWorktree(w) },
    ]);
  };
}

async function removeWorktree(w) {
  const links = await invoke("worktree_links", { path: w.path });
  if (links.length) {
    const ok = await confirmBox("A worktree tem junctions/symlinks", `Remover a worktree com eles poderia apagar o conteúdo para onde apontam:\n\n${links.join("\n")}\n\nRemover só os links (o conteúdo original fica intacto) e depois a worktree?`, "Remover links e worktree");
    if (!ok) return;
    try { await invoke("remove_links", { paths: links }); } catch (e) { return toast(String(e), true); }
  } else if (!(await confirmBox("Remover worktree?", w.path, "Remover"))) return;
  try { await git(["worktree", "remove", w.path]); refresh(true); toast("Worktree removida"); }
  catch (e) {
    if (await confirmBox("Worktree com alterações", e.message + "\n\nForçar a remoção? Alterações não commitadas dela serão perdidas.", "Forçar")) run("Removendo worktree", () => git(["worktree", "remove", "--force", w.path]));
  }
  if (norm(w.path) === S.repo) removeRepo(S.repo);
}

// ---------- rebase interativo visual ----------
const RB_ACTS = { pick: "Manter", reword: "Editar mensagem", squash: "Juntar com o de cima", fixup: "Juntar (descartar a mensagem)", drop: "Descartar" };
async function interactiveRebase(c) {
  const root = !c.parents.length;
  const out = await git(["log", "--reverse", "--format=%H%x1f%P%x1f%an%x1f%at%x1f%s%x1f%B%x1e", root ? "HEAD" : `${c.sha}^..HEAD`]);
  const rows = out.split("\x1e").map((r) => r.replace(/^\n/, "")).filter(Boolean).map((r) => {
    const [sha, parents, author, at, subject, body] = r.split("\x1f");
    return { sha, merge: parents.split(" ").length > 1, author, at: +at, subject, msg: body.trim(), act: "pick" };
  });
  if (!rows.some((r) => r.sha === c.sha)) return toast("Esse commit não está na branch atual.", true);
  if (rows.some((r) => r.merge)) return toast("Há commits de merge no intervalo: o rebase interativo daqui não refaz merges.", true);
  const pend = new Set(S.pending.map((p) => p.sha));
  const pushed = rows.filter((r) => !pend.has(r.sha)).length;
  const p = panel(`Rebase interativo de ${S.st.head} (${rows.length} commits)`, `<p class="note">De cima (mais antigo) para baixo (mais novo). Arraste pelo ⋮⋮ para reordenar.${pushed ? ` <b class="warnt">${pushed} desses commits já estão no remoto: depois vai ser preciso push forçado.</b>` : ""}</p>
    <div class="plist" id="rbList"></div>
    <div class="btns pfoot"><span class="dim">Alterações não commitadas são guardadas e voltam no fim (--autostash).</span><span class="spacer"></span><button id="rbGo" class="primary">Executar rebase</button></div>`);
  const list = $("#rbList", p);
  const draw = () => {
    list.innerHTML = rows.map((r, i) => `<div class="prow rb-row ${r.act}" draggable="true" data-i="${i}">
      <div class="cl1"><span class="grip" title="Arrastar">⋮⋮</span>
        <select data-a="${i}">${Object.entries(RB_ACTS).map(([k, l]) => `<option value="${k}" ${r.act === k ? "selected" : ""} ${i === 0 && (k === "squash" || k === "fixup") ? "disabled" : ""}>${l}</option>`).join("")}</select>
        <span class="mono dim">${r.sha.slice(0, 7)}</span><span class="cmsg">${esc(r.subject)}</span><span class="when">${esc(r.author)} · ${ago(r.at)}</span></div>
      ${r.act === "reword" ? `<textarea data-m="${i}" spellcheck="false">${esc(r.msg)}</textarea>` : ""}</div>`).join("");
  };
  draw();
  list.onchange = (e) => { const i = e.target.dataset.a; if (i != null) { rows[i].act = e.target.value; draw(); } };
  list.oninput = (e) => { const i = e.target.dataset.m; if (i != null) rows[i].msg = e.target.value; };
  let from = null;
  list.ondragstart = (e) => { from = +e.target.closest("[data-i]")?.dataset.i; };
  list.ondragover = (e) => { if (from != null) e.preventDefault(); };
  list.ondrop = (e) => {
    const to = +e.target.closest("[data-i]")?.dataset.i;
    if (from == null || isNaN(to) || to === from) return;
    e.preventDefault();
    rows.splice(to, 0, rows.splice(from, 1)[0]);
    if (rows[0].act === "squash" || rows[0].act === "fixup") rows[0].act = "pick";
    from = null; draw();
  };
  $("#rbGo", p).onclick = async () => {
    const keep = rows.filter((r) => r.act !== "drop");
    if (!keep.length) return toast("Não dá para descartar todos os commits.", true);
    if (keep[0].act === "squash" || keep[0].act === "fixup") return toast("O primeiro commit que fica não pode ser juntado com um anterior.", true);
    const gd = norm((await git(["rev-parse", "--absolute-git-dir"])).trim()).replace(/\\/g, "/");
    const todo = [];
    for (const [i, r] of rows.entries()) {
      if (r.act === "reword") {
        await invoke("write_file", { path: `${gd}/blzr-msg-${i}`, content: r.msg + "\n" });
        todo.push(`pick ${r.sha}`, `exec git commit --amend --allow-empty -F '${gd}/blzr-msg-${i}'`);
      } else todo.push(`${r.act} ${r.sha}`);
    }
    await invoke("write_file", { path: `${gd}/blzr-todo`, content: todo.join("\n") + "\n" });
    p.close();
    runUndo("Rebase interativo", () => git(["rebase", "-i", "--autostash", root ? "--root" : `${c.sha}^`], { seqEditor: `cp '${gd}/blzr-todo'` }));
  };
}

// ---------- desfazer qualquer operação: reflog do HEAD ----------
async function reflogPanel() {
  const out = await git(["reflog", "-n150", "--format=%H%x1f%gs%x1f%ct"]).catch(() => "");
  const list = out.split("\n").filter(Boolean).map((l) => { const [sha, what, at] = l.split("\x1f"); return { sha, what, at: +at }; });
  const p = panel("Histórico de operações", `<p class="note">Cada linha é um ponto onde o HEAD esteve. "Voltar para cá" move ${esc(S.st.head)} para aquele ponto (reset --keep): commits desfeitos continuam recuperáveis aqui, e alterações não commitadas nunca são apagadas.</p>
    <div class="plist">${list.map((r, i) => `<div class="prow rf" data-i="${i}"><div class="cl1"><span class="mono dim">${r.sha.slice(0, 7)}</span><span class="cmsg">${esc(r.what)}</span><span class="when">${ago(r.at)} · ${fmtDate(r.at)}</span>${i ? `<button class="sm" data-go="${i}">Voltar para cá</button>` : `<span class="ref head">atual</span>`}</div></div>`).join("")}</div>`);
  $(".plist", p).onclick = async (e) => {
    const r = list[e.target.dataset.go]; if (!r) return;
    p.close();
    if (await confirmBox("Voltar para este ponto?", `${S.st.head} vai apontar para ${r.sha.slice(0, 7)} (${r.what}).`, "Voltar", false)) runUndo("Voltando no reflog", () => git(["reset", "--keep", r.sha]));
  };
}

// ---------- comparar branches ----------
async function compareBranches(a, b) {
  const [onlyB, onlyA, names, mb] = await Promise.all([
    commitsIn(`${a}..${b}`), commitsIn(`${b}..${a}`),
    git(["diff", "--name-status", "-z", "-M", `${a}...${b}`]).catch(() => ""),
    git(["merge-base", a, b]).then((x) => x.trim()).catch(() => ""),
  ]);
  const parts = names.split("\0").filter(Boolean), files = [];
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i][0];
    if (s === "R" || s === "C") { files.push({ s, orig: parts[i + 1], path: parts[i + 2] }); i += 2; } else files.push({ s, path: parts[++i] });
  }
  const items = [...onlyB.map((c) => ({ c })), ...onlyA.map((c) => ({ c })), ...files.map((f) => ({ f }))];
  let i = 0;
  const crow = (c) => `<div class="prow" data-i="${i++}"><div class="cl1"><span class="mono dim">${c.sha.slice(0, 7)}</span><span class="cmsg">${esc(c.subject)}</span></div><div class="cfoot"><b>${esc(c.author)}</b> · ${ago(c.at)} · ${fmtDate(c.at)}</div></div>`;
  const frow = (f) => `<div class="prow" data-i="${i++}"><div class="cl1"><span class="st st-${f.s}">${f.s}</span><span class="path">${pathHtml(f.path)}</span></div></div>`;
  const p = panel(`Comparar ${b} com ${a}`, `<div class="pcols"><div class="pside"><div class="plist">
      <div class="psec">Em ${esc(b)}, não em ${esc(a)} · ${onlyB.length}</div>${onlyB.map(crow).join("") || `<div class="note">Nada.</div>`}
      <div class="psec">Em ${esc(a)}, não em ${esc(b)} · ${onlyA.length}</div>${onlyA.map(crow).join("") || `<div class="note">Nada.</div>`}
      <div class="psec">Arquivos que ${esc(b)} muda · ${files.length}</div>${files.map(frow).join("") || `<div class="note">Nenhum.</div>`}
    </div></div><div class="diff pmain" id="cmpDiff"><div class="note">${onlyB.length} commit(s) a trazer, ${files.length} arquivo(s) diferentes. Selecione um item.</div></div></div>`);
  let seq = 0;
  const pick = navList($(".plist", p), items.length, async (k) => {
    const it = items[k], my = ++seq, el = $("#cmpDiff", p);
    if (it.f && IMG.test(it.f.path)) return showImages(el, it.f.s !== "A" && mb ? `${mb}:${it.f.orig || it.f.path}` : null, it.f.s !== "D" ? `${b}:${it.f.path}` : null, it.f.path, () => my === seq);
    const d = it.f
      ? await git(["diff", "--no-ext-diff", "-M", ...diffFlags(), `${a}...${b}`, "--", ...(it.f.orig ? [it.f.orig, it.f.path] : [it.f.path])])
      : await git(["show", "--format=", "--no-ext-diff", "-M", ...diffFlags(), it.c.sha]);
    if (my === seq) renderDiff(el, parseDiff(d), { path: it.f?.path || "", refetch: () => pick(k) });
  });
  $(".plist", p).focus();
  if (items.length) pick(0);
}

// ---------- Pull Requests (gh com o login do PC) ----------
async function repoSlug() {
  const remote = S.remotes.includes("origin") ? "origin" : S.remotes[0];
  return remote ? ghSlug(await git(["remote", "get-url", remote]).catch(() => "")) : null;
}
async function ghRun(args, cwd = null) {
  const r = await invoke("gh", { args, cwd });
  if (r.code) throw new Error(/auth login|not logged/i.test(r.stderr) ? "O GitHub CLI não está logado. Rode no terminal: gh auth login" : r.stderr.trim() || "gh falhou");
  return r.stdout;
}
function checksBadge(list) {
  if (!list?.length) return "";
  const st = (x) => x.conclusion || x.state || "";
  if (list.some((x) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(st(x)))) return `<span class="ref bad" title="CI falhou">✗ CI</span>`;
  if (list.some((x) => (x.status && x.status !== "COMPLETED") || st(x) === "PENDING")) return `<span class="ref warn" title="CI rodando">● CI</span>`;
  return `<span class="ref okb" title="CI passou">✓ CI</span>`;
}
const REVIEW = { APPROVED: ["aprovado", "okb"], CHANGES_REQUESTED: ["pediram mudanças", "bad"], REVIEW_REQUIRED: ["aguardando review", ""] };
let prState = "open";
async function viewPRs() {
  const seq = renderSeq, v = $("#view");
  v.innerHTML = `<div class="col grow"><div class="bar"><select id="prState">${Object.entries({ open: "Abertos", merged: "Mergeados", closed: "Fechados", all: "Todos" }).map(([k, l]) => `<option value="${k}" ${k === prState ? "selected" : ""}>${l}</option>`).join("")}</select>
      <span class="spacer"></span><button id="prRef">Atualizar</button><button id="prNew" class="primary">Criar PR de ${esc(S.st.head)}</button></div>
    <div class="pcols"><div class="pside"><div class="plist" id="prList"><div class="note">Carregando PRs…</div></div></div>
    <div class="col pmain"><div class="bar" id="prBar"></div><div class="diff" id="prDiff"><div class="note">Selecione um PR.</div></div></div></div></div>`;
  $("#prState").onchange = (e) => { prState = e.target.value; viewPRs(); };
  $("#prRef").onclick = viewPRs;
  $("#prNew").onclick = () => openPR();
  const slug = await repoSlug();
  if (seq !== renderSeq) return;
  if (!slug) return ($("#prList").innerHTML = `<div class="note">O remote deste repositório não é do GitHub.</div>`);
  let list;
  try { list = JSON.parse(await ghRun(["pr", "list", "-R", slug, "--state", prState, "--limit", "60", "--json", "number,title,author,headRefName,baseRefName,isDraft,updatedAt,statusCheckRollup,reviewDecision,url,state"])); }
  catch (e) { if (seq === renderSeq) $("#prList").innerHTML = `<div class="note err">${esc(e.message)}</div>`; return; }
  if (seq !== renderSeq) return;
  if (!list.length) return ($("#prList").innerHTML = `<div class="note">Nenhum PR ${{ open: "aberto", merged: "mergeado", closed: "fechado", all: "" }[prState]}.</div>`);
  $("#prList").innerHTML = list.map((r, i) => {
    const rv = REVIEW[r.reviewDecision], at = Date.parse(r.updatedAt) / 1000;
    return `<div class="prow" data-i="${i}"><div class="cl1"><span class="mono dim">#${r.number}</span>${r.isDraft ? `<span class="ref">rascunho</span>` : ""}${r.state !== "OPEN" ? `<span class="ref">${r.state === "MERGED" ? "mergeado" : "fechado"}</span>` : ""}<span class="cmsg">${esc(r.title)}</span>${checksBadge(r.statusCheckRollup)}${rv ? `<span class="ref ${rv[1]}">${rv[0]}</span>` : ""}</div>
      <div class="cfoot"><img class="av" src="https://github.com/${encodeURIComponent(r.author.login)}.png?size=40" alt=""><b>${esc(r.author.name || r.author.login)}</b> · <span class="mono">${esc(r.headRefName)} → ${esc(r.baseRefName)}</span> · ${ago(at)}</div></div>`;
  }).join("");
  let my = 0;
  const pick = navList($("#prList"), list.length, async (i) => {
    const r = list[i], n = ++my;
    $("#prBar").innerHTML = `<b>#${r.number}</b><span class="cmsg">${esc(r.title)}</span><span class="spacer"></span>
      ${r.state === "OPEN" ? `<button class="sm primary" data-p="co">Checkout</button>` : ""}<button class="sm" data-p="web">Abrir no GitHub</button>`;
    $("#prBar").onclick = (e) => {
      if (e.target.dataset.p === "web") T.opener.openUrl(r.url);
      if (e.target.dataset.p === "co") run(`Checkout do PR #${r.number}`, () => ghRun(["pr", "checkout", String(r.number), "-R", slug], S.repo));
    };
    $("#prDiff").innerHTML = `<div class="note">Carregando diff…</div>`;
    const d = await ghRun(["pr", "diff", String(r.number), "-R", slug]).catch((e) => e.message);
    if (n === my && seq === renderSeq) renderDiff($("#prDiff"), parseDiff(d));
  });
  pick(0);
}

// ---------- remoto ----------
async function webUrl() {
  const remote = S.remotes.includes("origin") ? "origin" : S.remotes[0];
  if (!remote) return toast("Sem remote", true);
  const url = (await git(["remote", "get-url", remote])).trim();
  const m = url.match(/github\.com[:/](.+?)(?:\.git)?\/?$/);
  if (!m) return toast("Remote não é do GitHub: " + url, true);
  return "https://github.com/" + m[1];
}
async function openPR(branch = S.st.head) { const u = await webUrl(); if (u) T.opener.openUrl(`${u}/compare/${encodeURIComponent(branch)}?expand=1`); }

// operação de rede com o botão em estado "carregando" até terminar
async function netRun(act, label, fn) {
  const btn = $(`#top [data-act="${act}"]`);
  const text = btn.textContent;
  btn.classList.add("loading"); btn.disabled = true; btn.textContent = label + "…";
  try { return await run(label, fn); }
  finally { btn.classList.remove("loading"); btn.disabled = false; if (btn.textContent === label + "…") btn.textContent = text; renderTop(); }
}

const commitListHtml = (list, max = 30) => `<div class="clist">${list.slice(0, max).map((c) => `<div><span class="mono dim">${c.sha.slice(0, 7)}</span> <span class="grow">${esc(c.subject)}</span> <span class="when">${esc(c.author || "")} · ${ago(c.at)}</span></div>`).join("")}${list.length > max ? `<div class="dim">… e mais ${list.length - max}</div>` : ""}</div>`;
const report = (title, html) => dialog({ title, html, buttons: [{ id: "ok", label: "OK" }], noCancel: true });

// linhas de ref do stderr do fetch: " * [new branch] x -> origin/x", "   a..b  main -> origin/main"
function parseFetch(stderr) {
  const kinds = { "[new branch]": "nova branch", "[new tag]": "nova tag", "[deleted]": "removida", "[tag update]": "tag atualizada", "[new ref]": "nova ref" };
  return stderr.split("\n").map((l) => l.match(/^\s*[*+\-t!=]?\s*(\[[^\]]+\]|[0-9a-f]+\.{2,3}[0-9a-f]+)\s+(\S+)\s+->\s+(\S+)(.*)$/)).filter(Boolean)
    .map((m) => ({ kind: kinds[m[1]] || (m[4].includes("forced") ? "forçada" : "atualizada"), ref: m[3] === "(none)" ? m[2] : m[3] }));
}

async function doFetch() {
  let res;
  if (!(await netRun("fetch", "Buscando", async () => (res = await git(["fetch", "--all", "--prune", "--tags"], { full: true }))))) return;
  const refs = parseFetch(res.stderr);
  const st = S.st;
  const incoming = st.upstream ? await commitsIn("HEAD..@{u}") : [];
  const head = st.upstream
    ? incoming.length
      ? `<p class="big">↓ <b>${incoming.length}</b> commit(s) novo(s) em <b>${esc(st.upstream)}</b> que você ainda não tem. Use <b>Pull</b> para trazer.</p>${commitListHtml(incoming)}`
      : `<p class="big ok">✓ <b>${esc(st.head)}</b> está atualizada com <b>${esc(st.upstream)}</b>.</p>`
    : `<p class="big">A branch <b>${esc(st.head)}</b> ainda não foi publicada (sem upstream).</p>`;
  const out = S.pending.length ? `<p>↑ ${S.pending.length} commit(s) seu(s) ainda não enviado(s).</p>` : "";
  const refHtml = refs.length ? `<h4>Mudanças no remoto</h4><div class="clist">${refs.map((r) => `<div><span class="ref">${esc(r.kind)}</span> <span class="mono">${esc(r.ref)}</span></div>`).join("")}</div>` : `<p class="dim">Nenhuma branch ou tag mudou no remoto.</p>`;
  report("Fetch concluído", head + out + refHtml);
}

async function doPull(rebase = false) {
  const before = S.st.oid;
  if (!(await netRun("pull", "Puxando", () => git(["pull", rebase ? "--rebase" : "--no-rebase"])))) return;
  if (before && before !== S.st.oid) toast("Pull: feito.", false, { label: "Desfazer", fn: () => run("Desfazendo pull", () => git(["reset", "--keep", before])) });
  const got = before && before !== "(initial)" ? await commitsIn(`${before}..HEAD`) : [];
  report("Pull concluído", got.length ? `<p class="big">↓ Recebido(s) <b>${got.length}</b> commit(s) em <b>${esc(S.st.head)}</b>.</p>${commitListHtml(got)}` : `<p class="big ok">✓ Já estava atualizada. Nada novo para trazer.</p>`);
}

async function doPush(force = false) {
  const st = S.st;
  if (st.head === "(detached)") return toast("HEAD destacado: crie uma branch antes do push", true);
  if (force && !(await confirmBox("Push forçado?", `git push --force-with-lease (${st.head})\nSobrescreve o remoto se ninguém mais tiver enviado commits.`, "Forçar push"))) return;
  const remote = S.remotes.includes("origin") ? "origin" : S.remotes[0];
  if (!remote) return toast("Este repositório não tem remote. Adicione em ⋯ › Remotes.", true);
  const sent = S.pending.slice();
  if (!sent.length && st.upstream && !force) return report("Nada para enviar", `<p class="big ok">✓ <b>${esc(st.head)}</b> já está igual a <b>${esc(st.upstream)}</b>.</p>`);
  const ok = await netRun("push", force ? "Forçando push" : "Enviando", () => git(st.upstream ? ["push", ...(force ? ["--force-with-lease"] : [])] : ["push", "-u", remote, st.head]));
  if (ok) report("Push concluído", `<p class="big ok">↑ Enviado(s) <b>${sent.length}</b> commit(s) para <b>${esc(S.st.upstream || remote + "/" + st.head)}</b>.</p>${commitListHtml(sent)}`);
  return ok;
}

$("#top").onclick = async (e) => {
  const a = e.target.closest("[data-act]")?.dataset.act;
  if (!S.repo || !a) return;
  S.remotes = (await git(["remote"])).split("\n").filter(Boolean);
  if (a === "fetch") doFetch();
  if (a === "pull") doPull();
  if (a === "push") doPush();
  if (a === "more") moreMenu(e);
};
$("#branchBtn").onclick = () => { S.tab = "branches"; renderTab(); setTimeout(() => $("#brQ")?.focus(), 50); };

function moreMenu(e) {
  menu(e, [
    { label: "Abrir no VS Code", fn: () => invoke("open_in", { app: "code", path: S.repo }).catch(toast) },
    { label: "Abrir no Explorer", fn: () => T.opener.openPath(S.repo) },
    { label: "Abrir terminal aqui", fn: () => invoke("open_in", { app: "terminal", path: S.repo }).catch(toast) },
    { label: "Abrir no GitHub", fn: async () => { const u = await webUrl(); if (u) T.opener.openUrl(u + "/tree/" + encodeURIComponent(S.st.head)); } },
    { label: "Criar Pull Request", fn: () => openPR() },
    "-",
    { label: "Pull com rebase", fn: () => doPull(true) },
    { label: "Push forçado (with lease)…", fn: () => doPush(true) },
    { label: "Desfazer último commit (mantém alterações)", fn: async () => { if (await confirmBox("Desfazer último commit?", "git reset --soft HEAD~1 — as alterações voltam para o stage.", "Desfazer", false)) runUndo("Desfazendo commit", () => git(["reset", "--soft", "HEAD~1"])); } },
    { label: "Histórico de operações (desfazer)…", fn: reflogPanel },
    "-",
    { label: "Remotes…", fn: () => remotesDialog() },
    { label: "Otimizar repositório (fsmonitor, commit-graph)", fn: optimizeRepo },
    "-",
    { label: "Configurações… (Ctrl+,)", fn: settingsDialog },
    { label: "Verificar atualização do BLZR Git", fn: () => checkUpdate(true) },
  ]);
}

async function optimizeRepo() {
  const timeStatus = async () => { const t = performance.now(); await git(["status", "--porcelain=v2", "-z", "--untracked-files=all"]); return Math.round(performance.now() - t); };
  const already = (await git(["config", "--get", "core.fsmonitor"], { ok: [0, 1] })).trim() === "true";
  let before, after;
  const ok = await run("Otimizando", async () => {
    before = await timeStatus();
    await git(["config", "core.fsmonitor", "true"]);
    await git(["config", "core.untrackedCache", "true"]);
    await git(["commit-graph", "write", "--reachable", "--changed-paths"]);
    await timeStatus(); // a 1ª leitura depois de ligar o fsmonitor sobe o daemon e monta o cache
    after = await timeStatus();
  });
  if (!ok) return;
  report("Repositório otimizado", `${already ? `<p class="dim">Este repositório já estava otimizado; o commit-graph foi regravado com os commits novos.</p>` : ""}
    <div class="clist">
      <div><span class="ref">core.fsmonitor</span><span class="grow">o Windows avisa o git quais arquivos mudaram, sem varrer a pasta toda</span></div>
      <div><span class="ref">core.untrackedCache</span><span class="grow">lembra as pastas sem arquivos novos entre um status e outro</span></div>
      <div><span class="ref">commit-graph</span><span class="grow">histórico, grafo e contadores ↑↓ mais rápidos</span></div>
    </div>
    <p class="big">Status: <b>${before} ms</b> → <b class="ok">${after} ms</b></p>
    <p class="dim">Vale só para este repositório. O app não muda mais nada sozinho.</p>`);
}

async function remotesDialog() {
  const out = (await git(["remote", "-v"])).split("\n").filter((l) => l.endsWith("(fetch)")).map((l) => l.split(/\s+/).slice(0, 2).join("  "));
  const r = await dialog({ title: "Remotes", text: out.join("\n") || "Nenhum remote.", fields: [{ name: "n", label: "Nome", ph: "upstream" }, { name: "u", label: "URL (vazio = remover o remote com esse nome)" }], buttons: [{ id: "ok", label: "Salvar" }] });
  if (!r?.n) return;
  run(r.u ? "Adicionando remote" : "Removendo remote", () => git(r.u ? ["remote", "add", r.n, r.u] : ["remote", "remove", r.n]));
}

// ---------- configurações ----------
async function settingsDialog() {
  const cfg = async (k, scope) => (await git(["config", scope, "--get", k], { ok: [0, 1], cwd: S.repo || "." }).catch(() => "")).trim();
  const [gn, ge, ln, le] = S.repo ? await Promise.all([cfg("user.name", "--global"), cfg("user.email", "--global"), cfg("user.name", "--local"), cfg("user.email", "--local")]) : ["", "", "", ""];
  const fields = [
    { name: "fetchMin", label: "Fetch automático a cada (minutos, 0 desliga)", value: String(SET.fetchMin) },
    { name: "fetchAll", label: "Buscar também os outros repositórios da lista", type: "check", value: SET.fetchAll },
    { name: "notify", label: "Avisar quando chegar commit novo no remoto", type: "check", value: SET.notify },
    { name: "cloneDir", label: "Pasta padrão para clonar", value: SET.cloneDir, ph: "D:\\GitHub" },
  ];
  if (S.repo) fields.push(
    { name: "name", label: `Nome do autor só em ${label(S.repo)} (vazio = global: ${gn || "não definido"})`, value: ln, ph: gn },
    { name: "email", label: `E-mail do autor só em ${label(S.repo)} (vazio = global: ${ge || "não definido"})`, value: le, ph: ge },
  );
  const r = await dialog({ title: "Configurações", fields, buttons: [{ id: "ok", label: "Salvar" }] });
  if (!r) return;
  Object.assign(SET, { fetchMin: Math.max(0, +r.fetchMin || 0), fetchAll: r.fetchAll, notify: r.notify, cloneDir: r.cloneDir });
  saveSet(); scheduleFetch();
  if (!S.repo) return toast("Configurações salvas");
  // identidade do git só deste repositório (config local); vazio remove e volta a valer a global
  run("Salvando configurações", async () => {
    for (const [k, v, old] of [["user.name", r.name, ln], ["user.email", r.email, le]]) {
      if (v === old) continue;
      await git(v ? ["config", k, v] : ["config", "--unset", k], { ok: [0, 5] });
    }
  });
}

// ---------- paleta de comandos (Ctrl+K) ----------
async function palette() {
  if (!$("#modal").hidden) return;
  const go = (tab) => () => { S.tab = tab; renderTab(); };
  const cmds = [
    ...S.repos.map((r) => ({ g: "Repositório", l: label(r), sub: r, fn: () => openRepo(r) })),
    ...Object.entries({ changes: "Alterações", history: "Histórico", branches: "Branches & Tags", stash: "Stash", worktrees: "Worktrees", prs: "Pull Requests" }).map(([k, l]) => ({ g: "Aba", l, fn: go(k) })),
  ];
  if (S.repo) cmds.push(
    { g: "Ação", l: "Fetch", fn: doFetch }, { g: "Ação", l: "Pull", fn: () => doPull() }, { g: "Ação", l: "Pull com rebase", fn: () => doPull(true) },
    { g: "Ação", l: "Push", fn: () => doPush() }, { g: "Ação", l: "Push forçado (with lease)", fn: () => doPush(true) },
    { g: "Ação", l: "Nova branch", fn: () => newBranch() }, { g: "Ação", l: "Nova tag", fn: () => createTag("HEAD") }, { g: "Ação", l: "Novo stash", fn: newStash },
    { g: "Ação", l: "Histórico de operações (desfazer)", fn: reflogPanel }, { g: "Ação", l: "Criar Pull Request", fn: () => openPR() },
    { g: "Ação", l: "Otimizar repositório", fn: optimizeRepo }, { g: "Ação", l: "Remotes", fn: remotesDialog },
    { g: "Abrir", l: "Abrir no VS Code", fn: () => invoke("open_in", { app: "code", path: S.repo }).catch(toast) },
    { g: "Abrir", l: "Abrir no Explorer", fn: () => T.opener.openPath(S.repo) },
    { g: "Abrir", l: "Abrir terminal aqui", fn: () => invoke("open_in", { app: "terminal", path: S.repo }).catch(toast) },
    { g: "Abrir", l: "Abrir no GitHub", fn: async () => { const u = await webUrl(); if (u) T.opener.openUrl(u); } },
  );
  cmds.push({ g: "App", l: "Configurações", fn: settingsDialog }, { g: "App", l: "Clonar repositório", fn: cloneDialog }, { g: "App", l: "Verificar atualização", fn: () => checkUpdate(true) });
  if (S.repo) {
    const br = (await git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]).catch(() => "")).split("\n").filter(Boolean);
    for (const b of br) if (b !== S.st.head) cmds.push({ g: "Branch", l: `Checkout ${b}`, fn: () => checkout(b) }, { g: "Branch", l: `Comparar ${b} com ${S.st.head}`, fn: () => compareBranches(S.st.head, b) });
  }
  const m = $("#modal");
  m.innerHTML = `<div class="pal"><input id="palQ" placeholder="Digite um comando, repositório ou branch…" spellcheck="false" /><div id="palList"></div></div>`;
  m.hidden = false; m.classList.add("top");
  const q = $("#palQ"), list = $("#palList");
  let shown = [], cur = 0;
  const close = () => { m.hidden = true; m.innerHTML = ""; m.classList.remove("top"); m.onmousedown = null; document.removeEventListener("keydown", onKey, true); };
  const draw = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = cmds.filter((c) => { const t = `${c.g} ${c.l} ${c.sub || ""}`.toLowerCase(); return words.every((w) => t.includes(w)); }).slice(0, 50);
    cur = Math.min(cur, Math.max(0, shown.length - 1));
    list.innerHTML = shown.map((c, i) => `<div class="pi ${i === cur ? "on" : ""}" data-i="${i}"><span class="pg">${esc(c.g)}</span><span class="grow">${esc(c.l)}</span>${c.sub ? `<span class="dim mono">${esc(c.sub)}</span>` : ""}</div>`).join("") || `<div class="note">Nada encontrado.</div>`;
    list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };
  const exec = (c) => { close(); c?.fn(); };
  const onKey = (e) => {
    if (e.key === "Escape") { e.stopPropagation(); close(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); cur = (cur + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(1, shown.length); draw(); }
    else if (e.key === "Enter") { e.preventDefault(); exec(shown[cur]); }
  };
  document.addEventListener("keydown", onKey, true);
  q.oninput = () => { cur = 0; draw(); };
  list.onclick = (e) => { const i = e.target.closest("[data-i]")?.dataset.i; if (i != null) exec(shown[i]); };
  m.onmousedown = (e) => { if (e.target === m) close(); };
  draw(); q.focus();
}

// ---------- atualização do app ----------
async function checkUpdate(manual = false) {
  try {
    const u = await T.updater.check();
    if (!u) { if (manual) toast("O BLZR Git está atualizado."); return; }
    const b = $("#banner");
    b.className = "info"; b.hidden = false;
    b.innerHTML = `<b>BLZR Git ${esc(u.version)} disponível</b><span class="dim">${esc(u.body || "")}</span><span class="spacer"></span><button class="primary" id="doUpd">Atualizar e reiniciar</button>`;
    $("#doUpd").onclick = async () => {
      setStatus("Baixando atualização…", true); busy++;
      await u.downloadAndInstall();
      await T.process.relaunch();
    };
  } catch (e) { if (manual) toast("Atualização: " + e, true); }
}

// ---------- boot ----------
window.addEventListener("unhandledrejection", (e) => toast(String(e.reason?.message || e.reason), true));
window.addEventListener("error", (e) => toast(e.message, true));
T.event.listen("repo-changed", () => { if (!busy) refresh(); });
window.addEventListener("focus", () => { refresh(); scanRepos(); });
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key >= "1" && e.key <= "6") { S.tab = ["changes", "history", "branches", "stash", "worktrees", "prs"][e.key - 1]; renderTab(); }
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "p") $("#pushBtn").click();
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "l") $("#pullBtn").click();
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); palette(); }
  if (e.ctrlKey && e.key === ",") { e.preventDefault(); settingsDialog(); }
});
// fetch automático (intervalo nas Configurações) para os contadores ↑↓ ficarem certos
scheduleFetch();
setInterval(checkUpdate, 6 * 3600 * 1000);

(async () => {
  T.app.getVersion().then((v) => ($("#ver").textContent = "BLZR Git " + v));
  git(["--version"], { cwd: "." }).catch(() => "").then((v) => v && ($("#ver").textContent += " · " + v.trim().replace("git version ", "git ")));
  renderRepos();
  if (S.repo && !S.repos.includes(S.repo)) S.repo = S.repos[0] || null;
  await openRepo(S.repo);
  setTimeout(() => scanRepos(true), 8000); // a lateral espera o repositório aberto e a janela ficarem prontos
  setTimeout(checkUpdate, 3000);
})();

/* Oxyhub · sistema aberto dentro do Hub (hub.oxyhub.com.br/s/…).
   - marca a página com a classe "oxyhub-embed" (o CSS esconde a barra própria do sistema);
   - links para outros endereços (Hub, outros sistemas, sites externos) saem do quadro;
   - avisa o Hub do título e da página atual, para a aba e o endereço acompanharem;
   - menu do sistema no menu do Hub (como na Vercel): manda os itens marcados com
     data-oxyhub-nav / data-oxyhub-section / data-oxyhub-item; o Hub mostra e, quando alguém
     clica, pede para abrir o item aqui. Só depois que o Hub confirma, o menu próprio some
     (classe "oxyhub-nav-hub"). */
(function () {
  var HUB = "https://hub.oxyhub.com.br";
  // Sistemas com rotas em "#/…" (OxyProposal) usam data-route="hash" no <script>.
  var script = document.currentScript;
  var hashRoutes = !!(script && script.getAttribute("data-route") === "hash");
  var inFrame = false;
  try { inFrame = window.self !== window.top; } catch (e) { inFrame = true; }
  if (!inFrame) return;
  var root = document.documentElement;
  root.classList.add("oxyhub-embed");

  // Sem sessão neste sistema: a tela de login marcada com data-oxyhub-login pede ao Hub um acesso
  // (o Hub abre o sistema direto e só gera o acesso quando precisa; ele faz isso uma vez só).
  var askedLogin = false;
  function checkLogin() {
    if (askedLogin) return;
    var el = document.querySelector("[data-oxyhub-login]");
    if (!el) return;
    askedLogin = true;
    var next = el.getAttribute("data-oxyhub-login") || "/";
    try { window.parent.postMessage({ type: "oxyhub:need-login", path: next }, "https://hub.oxyhub.com.br"); } catch (err) { /* ignora */ }
  }
  setInterval(checkLogin, 400);
  document.addEventListener("DOMContentLoaded", checkLogin);
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || a.target) return;
    try {
      var u = new URL(a.href, location.href);
      if (u.origin !== location.origin && /^https?:$/.test(u.protocol)) a.target = "_top";
    } catch (err) { /* ignora */ }
  }, true);


  var DARK_CSS = "html[data-theme=\"dark\"] { color-scheme: dark; --color-canvas: #0c0e15; --color-canvas-2: #151823; --color-surface: #171a26; --color-ink: #eceef3; --color-ink-2: #c4c8d3; --color-muted: #9298a6; --color-line: #262a37; --color-line-2: #323747; --color-primary: #6e3bff; --color-primary-hover: #8257ff; --color-primary-soft: #221548; --color-primary-ink: #c8b6ff; --color-oxy-blue: #5b8cff; --color-oxy-cyan-ink: #5fdcef; --color-awaiting: #7db3f5; --color-awaiting-soft: #14273f; --color-approved: #4fd39a; --color-approved-soft: #10291f; --color-changes: #f2819f; --color-changes-soft: #3a1524; --color-draft: #aab0bc; --color-draft-soft: #23262f; } html[data-theme=\"dark\"] body::before { background-image: linear-gradient(to right, rgb(255 255 255 / 0.045) 1px, transparent 1px), linear-gradient(to bottom, rgb(255 255 255 / 0.045) 1px, transparent 1px); } html[data-theme=\"dark\"] body::after { background: radial-gradient(38rem 30rem at 8% -6%, rgb(71 0 255 / 0.30), transparent 70%), radial-gradient(34rem 28rem at 96% 8%, rgb(242 61 126 / 0.16), transparent 70%), radial-gradient(40rem 32rem at 70% 105%, rgb(0 170 255 / 0.16), transparent 70%), radial-gradient(30rem 26rem at 18% 92%, rgb(71 0 255 / 0.14), transparent 70%); } html[data-theme=\"dark\"] .glass { background: radial-gradient(34% 48% at 95% 12%, rgb(255 255 255 / 0.10), rgb(255 255 255 / 0) 60%), linear-gradient(180deg, rgb(30 34 48 / 0.72), rgb(22 25 36 / 0.62)) !important; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.07), inset 0 1px 0 rgb(255 255 255 / 0.10), inset 0 -1px 0 rgb(0 0 0 / 0.35), 0 30px 52px -28px rgb(0 0 0 / 0.8), 0 4px 10px -3px rgb(0 0 0 / 0.4) !important; } html[data-theme=\"dark\"] .glass-strong { background: linear-gradient(150deg, rgb(32 36 50 / 0.96), rgb(24 27 38 / 0.94)) !important; border-color: rgb(255 255 255 / 0.08) !important; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.08), inset 0 1px 0 rgb(255 255 255 / 0.10), 0 30px 52px -24px rgb(0 0 0 / 0.85) !important; } html[data-theme=\"dark\"] .glass-bar { background: rgb(14 16 24 / 0.72); border-bottom-color: rgb(255 255 255 / 0.06); box-shadow: 0 1px 0 rgb(0 0 0 / 0.4); } html[data-theme=\"dark\"] .glass-chip { background: rgb(255 255 255 / 0.07); border-color: rgb(255 255 255 / 0.10); box-shadow: none; } html[data-theme=\"dark\"] .glass-btn { background: linear-gradient(180deg, rgb(255 255 255 / 0.10), rgb(255 255 255 / 0.04)) !important; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.10), inset 0 1px 0 rgb(255 255 255 / 0.12), 0 10px 20px -12px rgb(0 0 0 / 0.7) !important; } html[data-theme=\"dark\"] .glass-btn:hover { background: rgb(255 255 255 / 0.14) !important; } html[data-theme=\"dark\"] .glass::before, html[data-theme=\"dark\"] .glass-btn::before { background: linear-gradient(160deg, rgb(255 255 255 / 0.22) 0%, rgb(255 255 255 / 0.04) 40%, rgb(255 255 255 / 0.02) 70%, rgb(255 255 255 / 0.14) 100%); } html[data-theme=\"dark\"] .bg-white { background-color: var(--color-surface) !important; } html[data-theme=\"dark\"] .hover\\:bg-white:hover { background-color: rgb(255 255 255 / 0.08) !important; } html[data-theme=\"dark\"] [class*=\"bg-white/\"] { background-color: rgb(255 255 255 / 0.06) !important; } html[data-theme=\"dark\"] input:not([type=\"checkbox\"], [type=\"radio\"], [type=\"range\"], [type=\"color\"]), html[data-theme=\"dark\"] select, html[data-theme=\"dark\"] textarea { background-color: rgb(255 255 255 / 0.05); color: var(--color-ink); } html[data-theme=\"dark\"] input[class*=\"border\"], html[data-theme=\"dark\"] select[class*=\"border\"], html[data-theme=\"dark\"] textarea[class*=\"border\"] { border-color: rgb(255 255 255 / 0.12) !important; box-shadow: none; } html[data-theme=\"dark\"] [class*=\"divide-line\"] > * + *, html[data-theme=\"dark\"] :is([class*=\"border-t\"], [class*=\"border-b\"], [class*=\"border-l\"], [class*=\"border-r\"])[class*=\"border-line\"]:not(.border, input, select, textarea) { border-color: rgb(255 255 255 / 0.07) !important; } html[data-theme=\"dark\"] .oxy-nav-label { color: #8a90a0; } html[data-theme=\"dark\"] .oxy-nav-item { color: #c4c8d3; } html[data-theme=\"dark\"] .oxy-nav-item:hover { background: rgb(255 255 255 / 0.06); color: #eceef3; } html[data-theme=\"dark\"] .oxy-nav-item[aria-current=\"page\"], html[data-theme=\"dark\"] .oxy-nav-item.is-active { background: rgb(255 255 255 / 0.10); color: #fff; box-shadow: 0 0 0 .5px rgb(255 255 255 / .08); } html[data-theme=\"dark\"] .oxy-nav-item[aria-current=\"page\"] svg, html[data-theme=\"dark\"] .oxy-nav-item.is-active svg { color: #a98bff; } html[data-theme=\"dark\"] .oxy-pagehead-title { color: #eceef3; } html[data-theme=\"dark\"] .oxy-pagehead-sub, html[data-theme=\"dark\"] .oxy-kpi-foot, html[data-theme=\"dark\"] .oxy-kpi-arrow { color: #9298a6; } html[data-theme=\"dark\"] .oxy-kpi-label { color: #c4c8d3; } html[data-theme=\"dark\"] .oxy-kpi-value { color: #6f9bff; } html[data-theme=\"dark\"] .oxy-kpi-value.is-zero { color: rgb(236 238 243 / .3); } html[data-theme=\"dark\"] .glass-bar [class*=\"border-l\"][class*=\"border-line\"] { border-color: rgb(255 255 255 / 0.12) !important; } html[data-theme=\"dark\"] .text-white { color: #fff; } @media (prefers-reduced-transparency: reduce) { html[data-theme=\"dark\"] .glass, html[data-theme=\"dark\"] .glass-strong, html[data-theme=\"dark\"] .glass-btn { background: #171a26 !important; } } html[data-theme=\"dark\"]{--canvas:#0c0e15;--ink:#eceef3;--muted:#9298a6;--primary:#6e3bff;--sidebar:#11131c;--color-header:#0c0e15;--color-grid-line:rgb(255 255 255 / .045)} html[data-theme=\"dark\"],html[data-theme=\"dark\"] body{background-color:#0c0e15;color:#eceef3}";
  function applyTheme(dark) {
    root.classList.toggle("dark", dark);
    root.setAttribute("data-theme", dark ? "dark" : "light");
    var st = document.getElementById("oxyhub-dark");
    if (dark && !st) {
      st = document.createElement("style");
      st.id = "oxyhub-dark";
      st.textContent = DARK_CSS;
      (document.head || root).appendChild(st);
    }
    try { sessionStorage.setItem("oxyhub-theme", dark ? "dark" : "light"); } catch (err) { /* ignora */ }
  }
  try { if (sessionStorage.getItem("oxyhub-theme") === "dark") applyTheme(true); } catch (err) { /* ignora */ }

  function post(msg) {
    try { window.parent.postMessage(msg, HUB); } catch (err) { /* ignora */ }
  }

  function navItems() {
    var box = document.querySelector("[data-oxyhub-nav]");
    if (!box) return [];
    var els = box.querySelectorAll("[data-oxyhub-item]");
    var out = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var sec = el.closest("[data-oxyhub-section]");
      var svg = el.querySelector("svg");
      var badge = el.querySelector("[data-oxyhub-badge], .oxy-nav-badge, .nav-count");
      var cls = typeof el.className === "string" ? el.className : "";
      out.push({
        s: sec ? sec.getAttribute("data-oxyhub-section") || "" : "",
        l: el.getAttribute("data-oxyhub-item") || "",
        i: svg ? svg.outerHTML.slice(0, 4000) : "",
        b: badge ? (badge.textContent || "").trim().slice(0, 6) : "",
        a: el.getAttribute("aria-current") === "page" || el.getAttribute("data-active") === "true" || /(^|\s)(active|is-active)(\s|$)/.test(cls),
        x: el.tagName === "A" && (function () { try { return new URL(el.href, location.href).origin !== location.origin; } catch (err) { return false; } })(),
      });
    }
    return out;
  }

  window.addEventListener("message", function (e) {
    if (e.origin !== HUB || e.source !== window.parent) return;
    var d = e.data || {};
    if (d.type === "oxyhub:nav-ack") root.classList.add("oxyhub-nav-hub");
    // Tema do Hub (Claro/Escuro): o sistema acompanha. Sistemas com tema escuro próprio (classe "dark")
    // usam o deles; os demais recebem o escuro padrão Oxyhub (tokens + vidro fumê).
    if (d.type === "oxyhub:theme") applyTheme(d.theme === "dark");
    if (d.type === "oxyhub:go" && typeof d.index === "number") {
      var box = document.querySelector("[data-oxyhub-nav]");
      var el = box && box.querySelectorAll("[data-oxyhub-item]")[d.index];
      if (el) el.click();
    }
  });

  var last = "";
  var lastNav = "";
  function send() {
    var path = hashRoutes ? (location.hash.replace(/^#/, "") || "/") : location.pathname + location.search;
    var key = document.title + "|" + path;
    if (key !== last) {
      last = key;
      post({ type: "oxyhub:page", title: document.title, path: path });
    }
    var items = navItems();
    var nav = JSON.stringify(items);
    if (nav !== lastNav) {
      lastNav = nav;
      post({ type: "oxyhub:nav", items: items });
    }
  }
  setInterval(send, 700);
  window.addEventListener("hashchange", send);
  window.addEventListener("popstate", send);
  document.addEventListener("click", function () { setTimeout(send, 60); });
  send();
})();

/* Rascunhos: o que a pessoa digita fica guardado nesta aba e volta se ela sair da página (ou do sistema, no Hub)
   e retornar antes de salvar. Só campos vazios são preenchidos de volta; senhas, cartões e arquivos nunca são guardados. */
(function () {
  if (window.__oxyDrafts) return;
  window.__oxyDrafts = true;
  var PREFIX = "oxy-draft:";
  var TTL = 24 * 60 * 60 * 1000;
  var SKIP = /password|senha|token|secret|cpf|cnpj|card|cart[aã]o|cvv|cvc|otp|c[oó]digo/i;
  function page() { return location.pathname + (location.hash || ""); }
  function fieldKey(el) {
    var form = el.form ? el.form.getAttribute("id") || el.form.getAttribute("aria-label") || "" : "";
    var label = el.getAttribute("name") || el.getAttribute("id") || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "";
    if (!label) {
      var all = Array.prototype.slice.call(document.querySelectorAll("input,textarea,select"));
      label = "#" + all.indexOf(el);
    }
    return form + "|" + el.tagName + "|" + label;
  }
  function eligible(el) {
    if (!el || !el.tagName || el.disabled || el.readOnly) return false;
    if (el.closest && el.closest("[data-no-draft]")) return false;
    var tag = el.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return !SKIP.test(fieldKey(el));
    if (tag !== "INPUT") return false;
    var t = (el.getAttribute("type") || "text").toLowerCase();
    if (!/^(text|search|email|url|tel|number|date|datetime-local|month|time)$/.test(t)) return false;
    if (/cc-|one-time-code|new-password|current-password/.test(el.getAttribute("autocomplete") || "")) return false;
    return !SKIP.test(fieldKey(el));
  }
  function load() {
    try {
      var d = JSON.parse(sessionStorage.getItem(PREFIX + page()) || "null");
      if (!d || Date.now() - d.at > TTL) return {};
      return d.fields || {};
    } catch (e) { return {}; }
  }
  function store(fields) {
    try {
      if (Object.keys(fields).length) sessionStorage.setItem(PREFIX + page(), JSON.stringify({ at: Date.now(), fields: fields }));
      else sessionStorage.removeItem(PREFIX + page());
    } catch (e) { /* ignora */ }
  }
  document.addEventListener("input", function (e) {
    var el = e.target;
    if (!eligible(el) || !e.isTrusted) return;
    var f = load();
    if (el.value === "") delete f[fieldKey(el)];
    else f[fieldKey(el)] = String(el.value).slice(0, 20000);
    store(f);
  }, true);
  document.addEventListener("change", function (e) {
    var el = e.target;
    if (!eligible(el) || !e.isTrusted || el.tagName !== "SELECT") return;
    var f = load();
    f[fieldKey(el)] = el.value;
    store(f);
  }, true);
  // Salvou/enviou: o rascunho daquela página deixa de valer.
  document.addEventListener("submit", function () { setTimeout(function () { store({}); }, 0); }, true);
  // Devolve o texto aos campos vazios (funciona com React: usa o setter nativo e dispara o evento).
  function setNative(el, v) {
    var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  // Cada campo novo na tela (inclusive depois de voltar à página) recebe o rascunho uma vez.
  var seen = typeof WeakMap === "function" ? new WeakMap() : null;
  function restore() {
    if (!seen) return;
    var f = load();
    var changed = false;
    Array.prototype.forEach.call(document.querySelectorAll("input,textarea,select"), function (el) {
      if (!eligible(el)) return;
      var k = fieldKey(el);
      var info = seen.get(el);
      if (!info) {
        seen.set(el, { at: Date.now() });
        if (k in f && (el.tagName === "SELECT" || el.value === "")) setNative(el, f[k]);
        return;
      }
      // O sistema limpou o campo sozinho (ex.: enviou a mensagem): o rascunho daquele campo acaba.
      if (Date.now() - info.at > 2000 && el.value === "" && k in f && document.activeElement !== el) {
        delete f[k];
        changed = true;
      }
    });
    if (changed) store(f);
  }
  setInterval(restore, 600);
  document.addEventListener("DOMContentLoaded", restore);
})();

// Popup do Ponto — timer + ledger por dia. Um compose card que morfa entre
// timer / rodando / manual; abaixo, o histórico agrupado por dia (Clockify-like).
// Fala com o service worker via chrome.runtime.sendMessage; sem estado remoto próprio.

import {
  t, applyLocale, locale, formatTime, formatDate,
  formatTimeValue, parseTimeValue, formatDateValue, parseDateValue, uses24HourClock
} from "../shared/i18n.js";
const $ = (sel) => document.querySelector(sel);
const send = (type, payload) => chrome.runtime.sendMessage({ type, payload });

// Ícones do Lucide (mesmos do app Ponto); currentColor herda a cor do texto.
const ICON_TRASH = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const ICON_MORE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>';

// Aplica as strings de UI no DOM. Reexecutável: roda no boot (locale do browser)
// e de novo quando o locale do app chega/muda, sem string de UI hardcoded.
function applyI18n() {
  // Idioma do documento = locale do app. Além da acessibilidade (leitores de tela
  // pronunciam no idioma certo), é o que faz Firefox/Safari renderizarem os
  // <input type=time|date|datetime-local> em 12h ou 24h conforme a língua.
  // No Chrome esses campos seguem o locale da UI do BROWSER e ignoram `lang` —
  // por isso a hora exibida FORA dos inputs vem do Intl (ver formatTime).
  document.documentElement.lang = locale() || "pt-BR";

  // Textos e placeholders declarados no HTML.
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });

  // Rótulos acessíveis para controles sem <label> visível.
  $("#description").setAttribute("aria-label", t("popup_description_placeholder"));
  $("#project-trigger").setAttribute("aria-label", t("popup_project_label"));
  $("#tags-trigger").setAttribute("aria-label", t("popup_tags_label"));
  $("#btn-billable").setAttribute("aria-label", t("popup_billable"));
  $("#btn-billable").title = t("popup_billable");
  $("#btn-edit-start").setAttribute("aria-label", t("popup_start_edit"));
  $("#btn-edit-start").title = t("popup_start_edit");
  $("#btn-refresh").setAttribute("aria-label", t("popup_refresh"));
  $("#btn-refresh").title = t("popup_refresh");
  $("#link-app").setAttribute("aria-label", t("popup_open_app"));
  $("#link-app").title = t("popup_open_app");
  $("#btn-options").title = t("popup_preferences");
  $("#btn-options").setAttribute("aria-label", t("popup_preferences"));
  $("#manual-start-time").setAttribute("aria-label", t("popup_manual_start"));
  $("#manual-end-time").setAttribute("aria-label", t("popup_manual_end"));
  $("#manual-date").setAttribute("aria-label", t("popup_manual_start"));
  $("#manual-duration").setAttribute("aria-label", t("popup_manual_duration"));
}
applyI18n();

const state = {
  timers: [],             // entries rodando (uma por cliente), a mais recente primeiro
  entry: null,            // a que está no card, ou null (nenhuma, ou compondo outra)
  catalog: { projects: [], tags: [] },
  tasks: [],              // tasks do projeto selecionado
  entries: [],            // 1ª página do histórico (finalizadas), started_at DESC
  projectId: null, taskId: null, tagIds: new Set(),
  mode: "timer",          // "timer" | "manual"
  clockHandle: null,
  ledgerHandle: null,     // relógio dos totais (dia/semana) com timer rodando
  editingStart: false,    // editando o horário de início do timer rodando?
  startEditInitial: null  // valor do campo ao abrir a edição (detecta no-op)
};

function show(viewId) {
  for (const id of ["view-setup", "view-error", "view-main"]) $("#" + id).hidden = id !== viewId;
}

// --- Formatação ---------------------------------------------------------------

function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}
// Total de dia/semana: "18:42" (sem segundos).
function formatHM(totalSeconds) {
  const m = Math.round(totalSeconds / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}
// Hora no locale do APP (en → 2:05 PM, pt-BR → 14:05), não no do browser.
function formatClockTime(date) {
  return formatTime(date);
}
function projectOf(entry) { return state.catalog.projects.find((p) => p.id === entry?.project_id) || null; }

// --- Timers rodando (um por cliente) -------------------------------------------

// Recebe a lista do servidor. Mantém no card a entry que já estava lá enquanto ela
// rodar; compondo outra (entry null com timers), continua compondo.
function setTimers(timers) {
  const composing = !state.entry && state.timers.length > 0;
  const shown = timers.find((e) => e.id === state.entry?.id);
  state.timers = timers;
  showTimer(composing ? null : shown || timers[0] || null);
}

// Põe no card um timer rodando, ou null pra compor um novo.
function showTimer(entry) {
  if (entry?.id !== state.entry?.id) state.editingStart = false;
  state.entry = entry;
}

function renderTimerChips() {
  const box = $("#timer-chips");
  box.hidden = state.timers.length === 0;
  box.replaceChildren(...[...state.timers, null].map((entry) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "timer-chip";
    chip.textContent = entry
      ? projectOf(entry)?.name || entry.description || t("popup_no_project")
      : `+ ${t("popup_new_timer")}`;
    if (entry) chip.title = entry.description || t("popup_no_description");
    chip.setAttribute("aria-pressed", String((entry?.id ?? null) === (state.entry?.id ?? null)));
    chip.addEventListener("click", () => {
      if (entry) { showTimer(entry); renderCompose(); }
      else { state.entry = null; enterIdle(); }
    });
    return chip;
  }));
}

// --- Compose card: estados (timer / rodando / manual) -------------------------

function renderCompose() {
  const card = $("#compose");
  const running = Boolean(state.entry);
  card.dataset.running = running ? "true" : "false";
  card.dataset.mode = state.mode;
  renderTimerChips();

  // Visibilidade por estado. A meta-row (projeto/task/tags/faturável) fica SEMPRE
  // visível — inclusive rodando, pra editar no meio do timer (cada mudança faz
  // PATCH na entry rodando). O resumo read-only foi aposentado.
  $("#compose-eyebrow").hidden = !(state.mode === "manual" && !running);
  $("#meta-row").hidden = false;
  $("#run-timer").hidden = !running;
  $("#manual-times").hidden = running || state.mode !== "manual";
  $("#btn-primary").hidden = false;

  // Ícone do botão redondo: ■ rodando · ＋ manual · ▶ timer.
  // NB: em SVG a IDL property `.hidden` NÃO reflete pro atributo `hidden` (só em
  // HTML), então o seletor [hidden] do CSS não pegaria. Usamos toggleAttribute.
  const setHidden = (el, on) => el.toggleAttribute("hidden", on);
  setHidden($("#btn-primary .ico-play"), running || state.mode === "manual");
  setHidden($("#btn-primary .ico-stop"), !running);
  setHidden($("#btn-primary .ico-add"), running || state.mode !== "manual");
  $("#btn-primary").setAttribute("aria-label",
    running ? t("popup_stop") : state.mode === "manual" ? t("popup_manual_save") : t("popup_start"));

  // Ícone do toggle de modo (relógio no manual → volta pro timer).
  setHidden($("#btn-mode .ico-mode-manual"), state.mode === "manual");
  setHidden($("#btn-mode .ico-mode-timer"), state.mode !== "manual");
  $("#btn-mode").setAttribute("aria-label", state.mode === "manual" ? t("popup_mode_timer") : t("popup_mode_manual"));
  $("#btn-mode").title = $("#btn-mode").getAttribute("aria-label");
  $("#btn-mode").hidden = running;

  if (running) renderRunning();
  else { renderProjectChip(); renderTagsChip(); renderBillableChip(); }
}

function renderRunning() {
  const entry = state.entry;
  $("#description").value = entry.description || "";

  // Espelha o estado de edição no que a entry rodando tem, pra a meta-row já vir
  // preenchida e editável (cada mudança faz PATCH). Só sincroniza uma vez por
  // entry (marca no dataset) pra não sobrescrever uma edição em andamento.
  if ($("#compose").dataset.syncedEntry !== String(entry.id)) {
    $("#compose").dataset.syncedEntry = String(entry.id);
    state.projectId = entry.project_id ?? null;
    state.taskId = entry.task_id ?? null;
    state.tagIds = new Set((entry.tag_ids) || (entry.tags || []).map((x) => x.id));
    $("#btn-billable").dataset.touched = "1";
    $("#btn-billable").setAttribute("aria-pressed", entry.billable ? "true" : "false");
    // Carrega as tasks do projeto da entry (pro picker de task funcionar).
    if (state.projectId != null) {
      send("tasks:get", { projectId: state.projectId }).then((res) => {
        if (res.ok) { state.tasks = res.data; renderProjectChip(); }
      });
    } else { state.tasks = []; }
  }
  renderProjectChip();
  renderTagsChip();
  renderBillableChip();

  $("#run-started").textContent = t("popup_started_at", formatClockTime(new Date(entry.started_at)));

  // Alterna entre a linha do cronômetro e o editor de início. Ao editar, o campo
  // datetime-local (só preenchido ao ENTRAR em edição) toma o lugar do elapsed.
  $("#run-timer").hidden = state.editingStart;
  $("#start-edit").hidden = !state.editingStart;

  clearInterval(state.clockHandle);
  const tick = () => { $("#clock").textContent = formatDuration((Date.now() - new Date(entry.started_at).getTime()) / 1000); };
  tick();
  state.clockHandle = setInterval(tick, 500);
}

// Entra no modo de edição do horário de início: preenche o campo com o started_at
// atual (em hora local, com segundos) e foca. O render cuida da troca de layout.
function beginEditStart() {
  if (!state.entry) return;
  state.editingStart = true;
  // Guarda o valor inicial do campo (já truncado à precisão do input) pra o commit
  // detectar "não mudou nada" sem tropeçar nos milissegundos do started_at do servidor.
  setStartField(new Date(state.entry.started_at));
  state.startEditInitial = $("#start-input").dataset.value;
  renderCompose();
  $("#start-input").focus();
}

function cancelEditStart() {
  state.editingStart = false;
  renderCompose();
}

// Confirma a edição: lê o campo como hora LOCAL, valida (não pode ser no futuro)
// e persiste via PATCH na entry rodando. O elapsed recalcula sozinho no próximo
// tick, pois deriva de state.entry.started_at (que patchRunning atualiza).
function commitEditStart() {
  if (!state.entry) return;
  const text = $("#start-input").value.trim();
  if (!text) return cancelEditStart();
  // Campo de texto livre ⇒ pode não parsear. Diferente do datetime-local, aqui
  // é preciso avisar e segurar o editor aberto em vez de descartar a edição.
  const next = parseStartField(text, new Date(state.entry.started_at));
  if (!next) { toast(t("popup_start_invalid_error")); $("#start-input").focus(); return; }
  const raw = toLocalInput(next);
  // Futuro ⇒ elapsed negativo: avisa e mantém o editor aberto pra correção.
  if (next.getTime() > Date.now()) { toast(t("popup_start_future_error")); $("#start-input").focus(); return; }

  state.editingStart = false;
  // Só faz PATCH se o valor EXIBIDO mudou (evita no-op que dropa sub-segundos).
  if (raw !== state.startEditInitial) patchRunning({ started_at: next.toISOString() });
  renderCompose();
}

// Persiste um atributo da entry RODANDO (PATCH). Usado quando a meta-row é editada
// no meio do timer. Atualiza o cache local da entry pra o render seguir coerente.
async function patchRunning(attrs) {
  if (!state.entry) return;
  const entry = state.entry;
  const before = { ...entry };
  Object.assign(entry, attrs);
  const res = await send("entry:update", { id: entry.id, attrs });
  // Recusado (ex.: o cliente do novo projeto já tem timer rodando): volta ao que está
  // no servidor em vez de mostrar uma troca que não aconteceu.
  if (res.status !== 422) return;
  Object.assign(entry, before);
  delete $("#compose").dataset.syncedEntry;
  toast(res.error);
  renderCompose();
}

// --- Meta chips ---------------------------------------------------------------

function renderProjectChip() {
  const selected = state.catalog.projects.find((p) => p.id === state.projectId) || null;
  const task = selected && state.taskId != null ? state.tasks.find((x) => x.id === state.taskId) : null;
  $("#project-dot").hidden = !selected;
  if (selected) $("#project-dot").style.background = selected.color;
  const label = $("#project-label");
  const trigger = $("#project-trigger");
  if (selected) {
    label.textContent = task ? `${selected.name} · ${task.name}` : selected.name;
    trigger.classList.remove("is-empty");
  } else {
    label.textContent = t("popup_project_label");
    trigger.classList.add("is-empty");
  }
}

function renderTagsChip() {
  const chip = $("#tags-trigger");
  const label = $("#tags-label");
  const selected = state.catalog.tags.filter((tag) => state.tagIds.has(tag.id));
  if (selected.length === 0) {
    label.textContent = "";
    chip.classList.add("is-empty");
  } else if (selected.length <= 2) {
    label.textContent = selected.map((x) => x.name).join(", ");
    chip.classList.remove("is-empty");
  } else {
    label.textContent = `${selected[0].name} +${selected.length - 1}`;
    chip.classList.remove("is-empty");
  }
}

function renderBillableChip() {
  const project = state.catalog.projects.find((p) => p.id === state.projectId);
  const on = $("#btn-billable").getAttribute("aria-pressed") === "true";
  // Só define default automaticamente quando não houve toque manual (data-touched).
  if (!$("#btn-billable").dataset.touched) {
    const def = Boolean(project && project.effective_rate_cents != null);
    $("#btn-billable").setAttribute("aria-pressed", def ? "true" : "false");
  } else {
    $("#btn-billable").setAttribute("aria-pressed", on ? "true" : "false");
  }
}
function billableOn() { return $("#btn-billable").getAttribute("aria-pressed") === "true"; }

// --- Combobox de projeto (dobra em tasks) -------------------------------------

const normalize = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// O painel de projeto tem duas telas: "projects" e "tasks" (após escolher um
// projeto com tasks). state guardado no dataset do painel.
function renderProjectPanel(filter = "") {
  const panel = $("#project-panel");
  const list = $("#project-list");
  list.innerHTML = "";

  if (panel.dataset.screen === "tasks") {
    const sub = document.createElement("li");
    sub.className = "combo-subhead";
    sub.textContent = t("popup_tasks_head");
    sub.style.cursor = "default";
    list.appendChild(sub);
    const items = [{ id: null, name: t("popup_no_task") }].concat(state.tasks)
      .filter((x) => !filter || normalize(x.name).includes(normalize(filter)));
    for (const task of items) {
      const li = document.createElement("li");
      li.tabIndex = -1;
      li.dataset.taskId = task.id ?? "";
      li.appendChild(document.createTextNode(task.name));
      if ((task.id ?? null) === state.taskId) li.setAttribute("aria-selected", "true");
      const check = document.createElement("span"); check.className = "check"; check.textContent = "✓";
      li.appendChild(check);
      li.addEventListener("click", () => selectTask(task.id ?? null));
      list.appendChild(li);
    }
    return;
  }

  const items = [{ id: null, name: t("popup_no_project"), color: null }]
    .concat(state.catalog.projects)
    .filter((p) => !filter || normalize(p.name).includes(normalize(filter)));
  for (const p of items) {
    const li = document.createElement("li");
    li.tabIndex = -1;
    li.dataset.id = p.id ?? "";
    if (p.color) { const dot = document.createElement("i"); dot.className = "dot"; dot.style.background = p.color; li.appendChild(dot); }
    li.appendChild(document.createTextNode(p.name));
    if ((p.id ?? null) === state.projectId) li.setAttribute("aria-selected", "true");
    const check = document.createElement("span"); check.className = "check"; check.textContent = "✓";
    li.appendChild(check);
    li.addEventListener("click", () => selectProject(p.id ?? null));
    list.appendChild(li);
  }
}

async function selectProject(projectId) {
  state.projectId = projectId;
  state.taskId = null;
  state.tasks = [];
  if (projectId != null) {
    const res = await send("tasks:get", { projectId });
    if (res.ok) state.tasks = res.data;
  }
  // Rodando: persiste na entry (trocar projeto re-congela a rate no servidor).
  if (state.entry) patchRunning({ project_id: projectId, task_id: null });
  renderProjectChip();
  renderBillableChip();
  // Se o projeto tem tasks, dobra o painel pra escolher a task; senão fecha.
  const panel = $("#project-panel");
  if (state.tasks.length > 0) {
    panel.dataset.screen = "tasks";
    $("#project-search").value = "";
    renderProjectPanel();
    $("#project-search").focus();
  } else {
    panel.hidden = true;
    panel.dataset.screen = "projects";
  }
}

function selectTask(taskId) {
  state.taskId = taskId;
  if (state.entry) patchRunning({ task_id: taskId });
  const panel = $("#project-panel");
  panel.hidden = true;
  panel.dataset.screen = "projects";
  renderProjectChip();
}

// --- Painel de tags (checklist) ----------------------------------------------

function renderTagsPanel(filter = "") {
  const list = $("#tags-list");
  list.innerHTML = "";
  const active = state.catalog.tags.filter((tag) => !tag.archived_at);
  const shown = active.filter((tag) => !filter || normalize(tag.name).includes(normalize(filter)));
  for (const tag of shown) {
    const li = document.createElement("li");
    li.tabIndex = -1;
    li.dataset.id = String(tag.id);
    li.appendChild(document.createTextNode(tag.name));
    if (state.tagIds.has(tag.id)) li.setAttribute("aria-selected", "true");
    const check = document.createElement("span"); check.className = "check"; check.textContent = "✓";
    li.appendChild(check);
    li.addEventListener("click", () => {
      if (state.tagIds.has(tag.id)) { state.tagIds.delete(tag.id); li.removeAttribute("aria-selected"); }
      else { state.tagIds.add(tag.id); li.setAttribute("aria-selected", "true"); }
      renderTagsChip();
      persistTagsIfRunning();
    });
    list.appendChild(li);
  }

  // "+ Criar 'X'": aparece quando há texto e nenhuma tag EXISTENTE bate exatamente
  // (case/acento-insensitive). Cria no servidor e já marca na seleção.
  const term = filter.trim();
  const exact = term && active.some((tag) => normalize(tag.name) === normalize(term));
  if (term && !exact) {
    const li = document.createElement("li");
    li.tabIndex = -1;
    li.className = "combo-create";
    li.appendChild(document.createTextNode(t("popup_tag_create", term)));
    li.addEventListener("click", () => createTag(term));
    list.appendChild(li);
  }
}

// Cria a tag no servidor, adiciona ao catálogo, marca na seleção e re-renderiza.
async function createTag(name) {
  const res = await send("tag:create", { name });
  if (res.ok) {
    const tag = res.data;
    // Evita duplicar no catálogo se o servidor devolver uma já existente.
    if (!state.catalog.tags.some((x) => x.id === tag.id)) state.catalog.tags.push(tag);
    state.tagIds.add(tag.id);
    $("#tags-search").value = "";
    renderTagsPanel();
    renderTagsChip();
    persistTagsIfRunning();
    $("#tags-search").focus();
  } else if (res.status === 422) {
    toast(res.error || t("popup_tag_create_failed"));
  } else fail(res);
}

// PATCH tag_ids na entry rodando (a meta-row é editável no meio do timer).
function persistTagsIfRunning() {
  if (state.entry) patchRunning({ tag_ids: [...state.tagIds] });
}

// --- Ledger por dia -----------------------------------------------------------

function dayKey(date) { return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`; }

function dayLabel(date) {
  const now = new Date();
  const today = dayKey(now);
  const yest = dayKey(new Date(now.getTime() - 86400000));
  const k = dayKey(date);
  if (k === today) return t("popup_today");
  if (k === yest) return t("popup_yesterday");
  return formatDate(date);
}

// Semana começa na segunda (padrão do app). Retorna epoch ms do início da semana.
function startOfWeek(now) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = (d.getDay() + 6) % 7;         // 0 = segunda
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

function renderLedger() {
  const ledger = $("#ledger");
  ledger.innerHTML = "";
  clearInterval(state.ledgerHandle);
  // Ledger = semana atual (o SERVIDOR filtra por `?since=segunda 00:00`, total
  // exato) + os 5 últimos finalizados, pra virada da semana não deixar o popup
  // vazio. O timer RODANDO não vira linha (ele está no topo), mas entra no total
  // do dia e da semana, que seguem contando a cada segundo. Com vários rodando (um
  // por cliente), o total soma todos, como no app.
  const weekStart = startOfWeek(new Date());
  const finished = state.entries.filter((e) => e.ended_at && e.duration_seconds != null);
  const shown = finished.filter((e, i) => i < 5 || new Date(e.started_at).getTime() >= weekStart);
  const running = state.timers.map((e) => new Date(e.started_at));
  const runningSeconds = (dates) => dates.reduce((sum, d) => sum + (Date.now() - d.getTime()) / 1000, 0);

  // Vazio de verdade só sem nenhum registro (nem semana, nem timer rodando).
  const empty = shown.length === 0 && !running.length;
  $("#ledger").hidden = empty;
  $("#ledger-empty").hidden = !empty;
  $("#week-line").hidden = empty;
  if (empty) {
    $("#ledger-empty p").textContent = t("popup_empty_ledger");
    return;
  }

  // Agrupa por dia (started_at DESC já vem do servidor). O dia de cada timer rodando
  // entra primeiro, mesmo que ainda não tenha nada finalizado.
  const groups = new Map();
  for (const date of running) groups.set(dayKey(date), { date, rows: [] });
  for (const e of shown) {
    const date = new Date(e.started_at);
    const k = dayKey(date);
    if (!groups.has(k)) groups.set(k, { date, rows: [] });
    groups.get(k).rows.push(e);
  }

  const weekFinished = finished
    .filter((e) => new Date(e.started_at).getTime() >= weekStart)
    .reduce((sum, e) => sum + e.duration_seconds, 0);
  const runningInWeek = running.filter((d) => d.getTime() >= weekStart);
  $("#week-line").querySelector(".week-label").textContent = t("popup_this_week");
  $("#week-total").hidden = false;

  const ticks = [() => { $("#week-total").textContent = formatHM(weekFinished + runningSeconds(runningInWeek)); }];

  for (const [k, { date, rows }] of groups) {
    const group = document.createElement("div");
    group.className = "day-group";
    const total = rows.reduce((sum, e) => sum + e.duration_seconds, 0);
    const live = running.filter((d) => k === dayKey(d));

    const head = document.createElement("div");
    head.className = "day-header";
    const name = document.createElement("span");
    name.className = "day-name";
    name.textContent = dayLabel(date);
    const dtot = document.createElement("span");
    dtot.className = "day-total tabular-nums";
    if (live.length) ticks.push(() => { dtot.textContent = formatHM(total + runningSeconds(live)); });
    else dtot.textContent = formatHM(total);
    head.append(name, dtot);
    group.appendChild(head);

    for (const e of rows) group.appendChild(renderEntryRow(e));
    ledger.appendChild(group);
  }

  const tick = () => ticks.forEach((f) => f());
  tick();
  if (running.length) state.ledgerHandle = setInterval(tick, 1000);
}

function renderEntryRow(e) {
  const li = document.createElement("div");
  li.className = "entry-row";

  // Bloco de texto em 2 linhas: descrição em cima; projeto · tags embaixo (como
  // no webapp). Ocupa a 1ª coluna do grid; duração e ações vão à direita.
  const main = document.createElement("div");
  main.className = "entry-main";

  const desc = document.createElement("span");
  desc.className = "entry-desc";
  if (e.description) desc.textContent = e.description;
  else { desc.textContent = t("popup_no_description"); desc.classList.add("subtle"); }

  const meta = document.createElement("div");
  meta.className = "entry-meta";
  const p = state.catalog.projects.find((x) => x.id === e.project_id) || null;
  const proj = document.createElement("span");
  proj.className = "entry-project";
  if (p) { const dot = document.createElement("i"); dot.className = "dot"; dot.style.background = p.color; proj.appendChild(dot); }
  proj.appendChild(document.createTextNode(p ? p.name : t("popup_no_project")));
  meta.appendChild(proj);

  // Tags da entry (vêm no JSON como {id,name}). Chips discretos, iguais aos do app.
  for (const tag of e.tags || []) {
    const chip = document.createElement("span");
    chip.className = "entry-tag";
    chip.textContent = tag.name;
    meta.appendChild(chip);
  }
  main.append(desc, meta);

  const dur = document.createElement("span");
  dur.className = "entry-duration tabular-nums";
  dur.textContent = formatDuration(e.duration_seconds);

  // Menu ⋮ SEMPRE visível no fim da linha; Continuar/Excluir moram só dentro dele.
  // A linha em si não é mais clicável (só exibição).
  const more = document.createElement("button");
  more.type = "button";
  more.className = "entry-icon entry-more";
  more.title = t("popup_menu_more");
  more.setAttribute("aria-label", t("popup_menu_more"));
  more.innerHTML = ICON_MORE;
  more.addEventListener("click", (ev) => { ev.stopPropagation(); toggleEntryMenu(e, li, more); });

  li.append(main, dur, more);
  return li;
}

// Menu ⋮: Continuar / Dividir / Excluir. Fecha ao clicar fora.
function toggleEntryMenu(entry, row, anchor) {
  const existing = row.querySelector(".entry-menu");
  if (existing) { existing.remove(); return; }
  document.querySelectorAll(".entry-menu").forEach((m) => m.remove());

  const menu = document.createElement("div");
  menu.className = "entry-menu";
  menu.addEventListener("click", (ev) => ev.stopPropagation());

  const mkBtn = (label, icon, cls, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    if (cls) b.className = cls;
    b.innerHTML = (icon || "") + `<span>${label}</span>`;
    b.addEventListener("click", fn);
    return b;
  };

  const cont = mkBtn(t("popup_resume_action"), ICON_PLAY, "", () => { menu.remove(); resumeEntry(entry.id); });
  const del = mkBtn(t("popup_delete_action"), ICON_TRASH, "danger", () => {
    menu.innerHTML = "";
    const confirm = document.createElement("div");
    confirm.className = "entry-confirm";
    const q = document.createElement("div"); q.textContent = t("popup_delete_confirm");
    const acts = document.createElement("div"); acts.className = "actions";
    const yes = document.createElement("button"); yes.className = "yes"; yes.textContent = t("popup_delete_yes");
    const no = document.createElement("button"); no.textContent = t("popup_delete_no");
    no.addEventListener("click", () => menu.remove());
    yes.addEventListener("click", async () => {
      const res = await send("entry:delete", { id: entry.id });
      menu.remove();
      if (res.ok) { state.entries = state.entries.filter((r) => r.id !== entry.id); renderLedger(); toast(t("popup_deleted")); }
      else fail(res);
    });
    acts.append(yes, no); confirm.append(q, acts); menu.append(confirm); yes.focus();
  });

  menu.append(cont, del);
  row.appendChild(menu);
}

async function resumeEntry(id) {
  const res = await send("entry:duplicate", { id });
  if (res.ok) { addTimer(res.data); renderCompose(); renderLedger(); }
  else if (res.status === 409) toast(t("popup_error_conflict"));
  else fail(res);
}

// --- Ações do timer -----------------------------------------------------------

// Timer recém-criado: entra na lista (o broadcast do SW pode ter chegado antes) e no card.
function addTimer(entry) {
  state.timers = [entry, ...state.timers.filter((e) => e.id !== entry.id)];
  showTimer(entry);
}

async function start() {
  const res = await send("timer:start", {
    description: $("#description").value.trim(),
    project_id: state.projectId,
    task_id: state.taskId,
    tag_ids: [...state.tagIds],
    billable: billableOn()
  });
  if (res.ok) {
    addTimer(res.data);
    if (res.warning === "extras") toast(t("popup_error_extras"));
    renderCompose();
    renderLedger();
  } else if (res.status === 409) toast(t("popup_error_conflict"));
  else fail(res);
}

async function stop() {
  const { id } = state.entry;
  const res = await send("timer:stop", { id });
  if (!res.ok && res.status !== 404) return fail(res);
  if (res.status === 204) toast(t("popup_discarded"));
  const rest = state.timers.filter((e) => e.id !== id);
  state.timers = rest;
  if (state.entry?.id === id) showTimer(rest[0] || null);
  await loadEntries();
  renderTimers();
}

// --- Modo manual --------------------------------------------------------------

function toggleMode() {
  state.mode = state.mode === "manual" ? "timer" : "manual";
  if (state.mode === "manual") {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 3600 * 1000);
    setFieldTime($("#manual-start-time"), toTimeInput(hourAgo));
    setFieldTime($("#manual-end-time"), toTimeInput(now));
    setFieldDate($("#manual-date"), toDateInput(now));
    syncDurationFromRange();
  }
  renderCompose();
  $("#description").focus();
}

async function saveManual() {
  const date = getFieldDate($("#manual-date"));
  const st = getFieldTime($("#manual-start-time"));
  const et = getFieldTime($("#manual-end-time"));
  // Campo vazio e campo com texto que não parseia são casos distintos: o primeiro
  // é "faltou preencher", o segundo é "está escrito errado".
  const blank = (el) => el.value.trim() === "";
  if (!date || !st || !et) {
    const anyBlank = blank($("#manual-date")) || blank($("#manual-start-time")) || blank($("#manual-end-time"));
    return toast(t(anyBlank ? "popup_manual_incomplete" : "popup_manual_invalid_error"));
  }
  const started = new Date(`${date}T${st}`);
  let ended = new Date(`${date}T${et}`);
  // Fim antes do início ⇒ atravessou meia-noite: soma 1 dia.
  if (ended <= started) ended = new Date(ended.getTime() + 86400000);
  if (!(ended > started)) return toast(t("popup_manual_bad_range"));

  const attrs = {
    description: $("#description").value.trim(),
    project_id: state.projectId,
    task_id: state.taskId,
    started_at: started.toISOString(),
    ended_at: ended.toISOString(),
    billable: billableOn()
  };
  const tagIds = [...state.tagIds];
  if (tagIds.length) attrs.tag_ids = tagIds;

  const res = await send("entry:create", { attrs });
  if (res.ok) {
    toast(t("popup_manual_saved"));
    state.mode = "timer";
    $("#description").value = "";
    await loadEntries();
    renderCompose();
    renderLedger();
  } else fail(res);
}

// Botão redondo: despacha conforme o estado.
function primaryAction() {
  if (state.entry) return stop();
  if (state.mode === "manual") return saveManual();
  return start();
}

// --- Campos ligados início·fim·duração (porta fiel do duration-fields) --------

function syncDurationFromRange() {
  const start = timeToMinutes(getFieldTime($("#manual-start-time")));
  let end = timeToMinutes(getFieldTime($("#manual-end-time")));
  if (start == null || end == null) return;
  if (end <= start) end += 1440;              // atravessa meia-noite
  $("#manual-duration").value = formatDurationClock(end - start);
}
function syncEndFromDuration() {
  const start = timeToMinutes(getFieldTime($("#manual-start-time")));
  const minutes = parseDuration($("#manual-duration").value);
  if (start == null || minutes == null) return;
  setFieldTime($("#manual-end-time"), minutesToTime((start + minutes) % 1440));
}
function timeToMinutes(v) {
  if (!v) return null;
  const [h, m] = v.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}
function minutesToTime(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// "2:30" · "2h30" · "2h" · "30m" · "90" · "2.5h" → minutos | null.
function parseDuration(raw) {
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  const clock = text.match(/^(\d+):([0-5]?\d)$/);
  if (clock) return parseInt(clock[1], 10) * 60 + parseInt(clock[2], 10);
  const hm = text.match(/^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m?)?$/);
  if (hm && (hm[1] || hm[2])) {
    const total = Math.round((hm[1] ? parseFloat(hm[1]) : 0) * 60) + (hm[2] ? parseInt(hm[2], 10) : 0);
    return total > 0 ? total : null;
  }
  return null;
}
function formatDurationClock(totalMinutes) {
  return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}`;
}
// Canônico do campo de início: YYYY-MM-DDTHH:MM:SS em hora LOCAL (sem timezone;
// ler de volta com new Date(v) reinterpreta como local). Mantém os segundos —
// é o que permite editar a hora sem perder a precisão do started_at.
function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function toTimeInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function toDateInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// --- Campos de hora/data (texto + valor canônico) -----------------------------
//
// Os campos são <input type=text> pra seguirem o locale do APP (os nativos seguem
// o do browser). Estes acessores preservam o contrato antigo do .value nativo: o
// resto do código continua lendo/escrevendo "HH:MM" e "YYYY-MM-DD" e não vê o
// texto localizado. O canônico mora em dataset.value; o .value é só o display.
//
// dataset.value vazio = o que está digitado ainda não parseia (usuário no meio da
// digitação, ou lixo). Quem lê trata como "campo inválido", igual a um input
// nativo vazio — daí saveManual cair no toast de incompleto em vez de gravar.

function setFieldTime(el, hhmm) {
  el.dataset.value = hhmm || "";
  el.value = hhmm ? formatTimeValue(hhmm) : "";
  el.dataset.lastGood = el.value;   // ponto de retorno pro enforceShape
}
function getFieldTime(el) { return el.dataset.value || null; }

function setFieldDate(el, iso) {
  el.dataset.value = iso || "";
  el.value = iso ? formatDateValue(iso) : "";
  el.dataset.lastGood = el.value;
}
function getFieldDate(el) { return el.dataset.value || null; }

// A validação é de FORMA INTEIRA, não caractere a caractere: o texto só é aceito
// se for prefixo de algo que pode virar um valor válido. Filtrar por caractere
// solto não funciona — "a" depois de dígito é legítimo (AM/PM), mas "09:05aaaa"
// não, e um filtro sem visão da string toda deixa passar a repetição.
//
// Cada regex casa o valor COMPLETO e todos os seus prefixos digitáveis, com os
// quantificadores opcionais ({0,2}, ?) representando "o usuário ainda está
// digitando". A tecla que levaria a string pra fora da forma é descartada.
//
// O sufixo AM/PM só existe em locale de 12h: em pt-BR digitar "a" não leva a
// lugar nenhum, então a letra é recusada de saída. Por isso as formas são
// construídas sob demanda (o locale só é conhecido depois das prefs chegarem) em
// vez de fixadas no módulo.
// Corpo numérico de cada campo (sem sufixo).
const TIME_BODY = "\\d{0,2}([:h.]?\\d{0,2})?";
const TIME_SEC_BODY = "\\d{0,2}([:h.]?\\d{0,2}([:.]?\\d{0,2})?)?";
const DATE_BODY = "\\d{0,2}([/.\\-]?\\d{0,2}([/.\\-]?\\d{0,4})?)?";
// Sufixo AM/PM: só em locale de 12h, e só DEPOIS de pelo menos um dígito — daí
// ser uma alternativa (corpo | corpo-com-dígito + sufixo) em vez de um grupo
// opcional com lookbehind, que desgruda o separador quando o corpo está vazio.
const withSuffix = (body) => uses24HourClock()
  ? `^${body}$`
  : `^(${body}|${body.replace("\\d{0,2}", "\\d{1,2}")}\\s?[ap](\\.?\\s?m\\.?)?)$`;

const timeShape    = () => new RegExp(withSuffix(TIME_BODY), "i");
const timeSecShape = () => new RegExp(withSuffix(TIME_SEC_BODY), "i");
// "1", "13/", "13/08", "13/08/20", "13/08/2026" — só dígitos e separadores.
const dateShape    = () => new RegExp(`^${DATE_BODY}$`);
// Campo de início: data + espaço + hora com segundos; a data é opcional (só hora
// mantém o dia atual).
// O withSuffix genérico não serve aqui: seus grupos são todos opcionais, e o
// replace que exige um dígito não os alcança — "a" sozinho passaria. A variante
// com sufixo é escrita à mão, ancorada num dígito antes da letra.
const START_BODY = `(${DATE_BODY})?\\s?(${TIME_SEC_BODY})?`;
const startShape = () => new RegExp(
  uses24HourClock() ? `^${START_BODY}$` : `^(${START_BODY}|${START_BODY}\\d\\s?[ap](\\.?\\s?m\\.?)?)$`, "i");

// Rejeita a última edição se ela tirou o texto da forma esperada, restaurando o
// valor anterior e a posição do cursor. Guardamos o último texto ACEITO no
// próprio elemento: no `input` o valor antigo já se perdeu.
function enforceShape(el, shape) {
  const val = el.value;
  // Vazio é sempre aceito: apagar tudo pra recomeçar não pode ser bloqueado.
  if (val === "" || shape.test(val)) { el.dataset.lastGood = val; return; }
  const good = el.dataset.lastGood ?? "";
  const pos = Math.max(0, el.selectionStart - (val.length - good.length));
  el.value = good;
  el.setSelectionRange(pos, pos);
}

// Setas ↑/↓ ajustam o valor, como no input nativo: ±1 minuto na hora (±1 hora com
// Shift) e ±1 dia na data. Só funciona quando o campo já tem valor válido.
function bindStepKeys(el, { get, set, step }) {
  el.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    const cur = get(el);
    if (!cur) return;
    e.preventDefault();
    set(el, step(cur, e.key === "ArrowUp" ? 1 : -1, e.shiftKey));
    el.dispatchEvent(new Event("input"));
  });
}

// Reparse a cada tecla: mantém o canônico em dia sem reescrever o texto embaixo
// do cursor (normalizar durante a digitação move o caret e atrapalha).
function bindTimeField(el, onChange) {
  el.addEventListener("input", () => {
    enforceShape(el, timeShape());
    el.dataset.value = parseTimeValue(el.value) || "";
    el.classList.toggle("invalid", el.value.trim() !== "" && !el.dataset.value);
    onChange?.();
  });
  bindStepKeys(el, {
    get: getFieldTime,
    set: setFieldTime,
    step: (hhmm, dir, big) => {
      const [h, m] = hhmm.split(":").map(Number);
      const total = (h * 60 + m + dir * (big ? 60 : 1) + 1440) % 1440;
      return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
    }
  });
  // Só no blur o texto vira a forma canônica exibida ("9" → "09:00" / "9:00 AM").
  // Se o texto não parseia (um "a" pendente de "9:05 am", p. ex.), tenta salvar o
  // que dá: reparseia ignorando a cauda incompleta, e só então desiste.
  el.addEventListener("blur", () => {
    const salvaged = el.dataset.value || parseTimeValue(el.value.replace(/[a-z.\s]+$/i, ""));
    setFieldTime(el, salvaged || null);
    el.classList.remove("invalid");
  });
}

function bindDateField(el, onChange) {
  el.addEventListener("input", () => {
    enforceShape(el, dateShape());
    el.dataset.value = parseDateValue(el.value) || "";
    el.classList.toggle("invalid", el.value.trim() !== "" && !el.dataset.value);
    onChange?.();
  });
  bindStepKeys(el, {
    get: getFieldDate,
    set: setFieldDate,
    step: (iso, dir, big) => {
      const [y, mo, d] = iso.split("-").map(Number);
      const dt = new Date(y, mo - 1, d + dir * (big ? 7 : 1));
      return toDateInput(dt);
    }
  });
  // Como no campo de hora: normaliza o que parseia e tenta salvar o resto tirando
  // um separador solto no fim ("13/08/" → 13/08 do ano corrente).
  el.addEventListener("blur", () => {
    const salvaged = el.dataset.value || parseDateValue(el.value.replace(/[/.\-\s]+$/, ""));
    setFieldDate(el, salvaged || null);
    el.classList.remove("invalid");
  });
}

// --- Campo do horário de início (data + hora + segundos) ----------------------
//
// Substitui o <input type=datetime-local step=1>. Exibe "<data> <hora>" no locale
// do app e guarda o Date canônico (ISO local, sem timezone) em dataset.value.

// Segundos importam aqui: o started_at tem precisão de segundo e editar a hora
// não pode zerá-los silenciosamente (mudaria o elapsed em até 59s).
function formatStartDisplay(date) {
  return `${formatDateValue(toDateInput(date))} ${formatTime(date, secondsTimeOpts())}`;
}
function secondsTimeOpts() {
  return uses24HourClock()
    ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }
    : { hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true };
}

function setStartField(date) {
  $("#start-input").dataset.value = toLocalInput(date);
  $("#start-input").value = formatStartDisplay(date);
  $("#start-input").dataset.lastGood = $("#start-input").value;
}

// Lê o campo → Date local, ou null. A data é OPCIONAL: só hora ("9:30", "14:05")
// mantém o dia de `fallbackDate`, que é o caso comum de "errei só a hora".
function parseStartField(text, fallbackDate) {
  const raw = String(text).trim();
  if (!raw) return null;

  // Separa a parte de data (se houver) da de hora. A hora é sempre o final da
  // string, e pode levar sufixo am/pm — daí o pedaço opcional no fim.
  const m = raw.match(/^(?:(.*?)[\s,]+)?(\d{1,2}(?:[:h.]\d{1,2}(?:[:.]\d{1,2})?)?(?:\s*[ap]\.?\s?m\.?)?)$/i);
  if (!m) return null;
  const [, datePart, timePart] = m;

  // Segundos: parseTimeValue só devolve HH:MM, então extraímos à parte.
  const secMatch = timePart.match(/^\d{1,2}[:h.]\d{1,2}[:.](\d{1,2})/);
  const seconds = secMatch ? Number(secMatch[1]) : 0;
  if (seconds > 59) return null;
  const hhmm = parseTimeValue(secMatch ? timePart.replace(/([:.])\d{1,2}(?=\s*(?:[ap]\.?\s?m\.?)?$)/i, "") : timePart);
  if (!hhmm) return null;

  const iso = datePart ? parseDateValue(datePart) : toDateInput(fallbackDate);
  if (!iso) return null;

  const [y, mo, d] = iso.split("-").map(Number);
  const [h, min] = hhmm.split(":").map(Number);
  const out = new Date(y, mo - 1, d, h, min, seconds);
  return isNaN(out.getTime()) ? null : out;
}

// Reexibe os campos no locale corrente (o canônico não muda). Chamado quando o
// idioma do app chega/muda, pra "14:05" virar "2:05 PM" sem perder o valor.
function refreshDateTimeFields() {
  for (const id of ["#manual-start-time", "#manual-end-time"]) {
    const el = $(id);
    if (el.dataset.value) setFieldTime(el, el.dataset.value);
  }
  const d = $("#manual-date");
  if (d.dataset.value) setFieldDate(d, d.dataset.value);
  const s = $("#start-input");
  if (s.dataset.value) setStartField(new Date(s.dataset.value));
}

// --- Erros / toast ------------------------------------------------------------

function fail(res) {
  if (res.error === "unconfigured") return show("view-setup");
  show("view-error");
  const auth = res.error === "auth";
  let message;
  if (auth) message = t("popup_error_auth");
  else if (!res.error || res.error === "network" || res.error === "badresponse") message = t("popup_error_network");
  else message = res.error;
  $("#error-message").textContent = message;
  $("#btn-error-configure").hidden = !auth;
}

let toastHandle;
function toast(text) {
  const el = $("#toast");
  el.textContent = text; el.hidden = false;
  clearTimeout(toastHandle);
  toastHandle = setTimeout(() => { el.hidden = true; }, 2500);
}

// --- Boot ---------------------------------------------------------------------

async function loadEntries() {
  const r = await send("entries:recent");
  if (r.ok) state.entries = r.data;
}

// Card e ledger conforme o que está em `state.entry`.
function renderTimers() {
  if (!state.entry) return enterIdle();
  show("view-main");
  renderCompose();
  renderLedger();
}

function enterIdle() {
  clearInterval(state.clockHandle);
  resetCompose();
  show("view-main");
  renderCompose();
  renderLedger();
  $("#description").focus();
}

// Zera o card pro próximo timer: descrição, projeto/task/tags/faturável e o marcador
// de sync da entry rodando. Sem isso, o texto/estado da entry anterior vazava pra
// a próxima (bug: descrição não limpava após o stop).
function resetCompose() {
  $("#description").value = "";
  state.editingStart = false;
  state.taskId = null;
  state.tasks = [];
  state.tagIds = new Set();
  // Projeto volta pro default do servidor (mesmo critério do boot).
  const def = state.catalog.projects.find((p) => p.default);
  state.projectId = def ? def.id : null;
  delete $("#btn-billable").dataset.touched;
  $("#btn-billable").setAttribute("aria-pressed", "false");
  delete $("#compose").dataset.syncedEntry;
  // Carrega tasks do projeto default (quieto) pro picker já ter opções.
  if (state.projectId != null) {
    send("tasks:get", { projectId: state.projectId }).then((res) => {
      if (res.ok) { state.tasks = res.data; renderProjectChip(); }
    });
  }
}

function applyPrefs(prefs) {
  const root = document.documentElement;
  const theme = prefs?.theme;
  if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
  else root.removeAttribute("data-theme");
  const accent = prefs?.accent;
  if (accent && accent !== "teal") root.setAttribute("data-accent", accent);
  else root.removeAttribute("data-accent");
}

// Reaplica locale (i18n) + tema/acento a partir das prefs e re-renderiza a UI
// se o idioma mudou. Idempotente: só repinta quando o override de locale muda.
async function applyPrefsAll(prefs) {
  applyPrefs(prefs);
  const localeChanged = await applyLocale(prefs);
  if (localeChanged) {
    applyI18n();
    // Campos de hora/data: reexibe no novo idioma preservando o valor canônico
    // (o texto "14:05" digitado antes vira "2:05 PM" sem virar outro horário).
    refreshDateTimeFields();
    // Textos que só existem depois do primeiro render (compose/ledger).
    if (!$("#view-main").hidden) { renderCompose(); renderLedger(); }
  }
}

async function bootPrefs() {
  const { prefsCache } = await chrome.storage.local.get("prefsCache");
  if (prefsCache?.data) await applyPrefsAll(prefsCache.data);
  const res = await send("prefs:get");
  if (res.ok) await applyPrefsAll(res.data);
}

async function boot() {
  bootPrefs();
  const cfg = await send("config:get");
  if (!cfg.ok || !cfg.data.configured) return show("view-setup");
  send("app:url").then((res) => { if (res.ok) $("#link-app").href = res.data; });
  const [timer, catalog] = await Promise.all([send("timer:get"), send("catalog:get")]);
  if (!timer.ok) return fail(timer);
  if (catalog.ok) state.catalog = catalog.data;
  const defaultProject = state.catalog.projects.find((p) => p.default);
  if (defaultProject) await selectProject(defaultProject.id);
  await loadEntries();
  setTimers(timer.data);
  show("view-main");
  renderCompose();
  renderLedger();
  if (!state.entry) $("#description").focus();
}

// Mudança externa (atalho, app, 409 re-sync): re-render.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "timer:changed") return;
  const before = state.entry?.id;
  const stopped = state.timers.some((e) => !msg.data.some((x) => x.id === e.id));
  setTimers(msg.data);
  // Compondo: só os chips e o total mudam, sem apagar o que está sendo digitado.
  const render = () => (state.entry || before ? renderTimers() : (renderTimerChips(), renderLedger()));
  if (stopped) loadEntries().then(render); else render();
});

// --- Listeners ----------------------------------------------------------------

for (const id of ["btn-configure", "btn-error-configure", "btn-options"]) {
  $("#" + id).addEventListener("click", () => chrome.runtime.openOptionsPage());
}
$("#btn-retry").addEventListener("click", boot);
$("#btn-refresh").addEventListener("click", async () => {
  const [timer, catalog] = await Promise.all([send("timer:get"), send("catalog:get")]);
  if (catalog.ok) state.catalog = catalog.data;
  if (timer.ok) setTimers(timer.data);
  await loadEntries();
  renderCompose();
  renderLedger();
  toast(t("popup_refresh"));
});
$("#btn-primary").addEventListener("click", primaryAction);
$("#btn-mode").addEventListener("click", toggleMode);

$("#btn-billable").addEventListener("click", () => {
  const on = billableOn();
  $("#btn-billable").dataset.touched = "1";
  $("#btn-billable").setAttribute("aria-pressed", on ? "false" : "true");
  if (state.entry) patchRunning({ billable: !on });
});

// Horário de início editável (timer rodando): lápis abre o editor; Enter/blur
// confirmam, Esc cancela. O flag `escaping` evita que o blur disparado PELO Esc
// re-comite o valor que acabou de ser descartado.
$("#btn-edit-start").addEventListener("click", beginEditStart);
let escaping = false;
// Aceita data E hora, então o filtro é a união dos dois conjuntos.
$("#start-input").addEventListener("input", () => enforceShape($("#start-input"), startShape()));
$("#start-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $("#start-input").blur(); }
  else if (e.key === "Escape") { e.preventDefault(); escaping = true; cancelEditStart(); }
  // ↑/↓ ajustam minutos (±1h com Shift), como nos campos manuais.
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const cur = parseStartField($("#start-input").value, new Date(state.entry?.started_at ?? Date.now()));
    if (!cur) return;
    e.preventDefault();
    cur.setMinutes(cur.getMinutes() + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 60 : 1));
    setStartField(cur);
  }
});
$("#start-input").addEventListener("blur", () => {
  if (escaping) { escaping = false; return; }
  if (state.editingStart) commitEditStart();
});

// Campos manuais ligados. bindTimeField/bindDateField mantêm o valor canônico em
// dataset.value a cada tecla e normalizam o texto exibido no blur; o callback é o
// mesmo sync de antes (duração ↔ intervalo).
bindTimeField($("#manual-start-time"), syncDurationFromRange);
bindTimeField($("#manual-end-time"), syncDurationFromRange);
bindDateField($("#manual-date"));
$("#manual-duration").addEventListener("input", syncEndFromDuration);

// Enter na descrição: dispara a ação primária do modo atual.
$("#description").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  if (state.entry) {
    // Rodando: Enter persiste a descrição (blur também persiste via change).
    $("#description").blur();
  } else primaryAction();
});
// Descrição da entry rodando: persiste via entry:update.
$("#description").addEventListener("change", () => {
  if (!state.entry) return;
  const description = $("#description").value.trim();
  state.entry.description = description;
  send("entry:update", { id: state.entry.id, attrs: { description } });
});

// Combobox de projeto: abre/fecha (sempre volta pra tela de projetos ao abrir).
const projectPanel = $("#project-panel");
$("#project-trigger").addEventListener("click", () => {
  const willOpen = projectPanel.hidden;
  $("#tags-panel").hidden = true;
  projectPanel.hidden = !willOpen;
  if (willOpen) {
    projectPanel.dataset.screen = "projects";
    $("#project-search").value = "";
    renderProjectPanel();
    $("#project-search").focus();
  }
});
$("#project-search").addEventListener("input", (e) => renderProjectPanel(e.target.value));

// Painel de tags.
const tagsPanel = $("#tags-panel");
$("#tags-trigger").addEventListener("click", () => {
  const willOpen = tagsPanel.hidden;
  projectPanel.hidden = true;
  tagsPanel.hidden = !willOpen;
  if (willOpen) { $("#tags-search").value = ""; renderTagsPanel(); $("#tags-search").focus(); }
});
$("#tags-search").addEventListener("input", (e) => renderTagsPanel(e.target.value));

// Teclado no combo de projeto: setas/Enter/Esc.
projectPanel.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); projectPanel.hidden = true; $("#project-trigger").focus(); return; }
  const items = [...$("#project-list").querySelectorAll("li:not(.combo-subhead)")];
  if (items.length === 0) return;
  const current = document.activeElement.closest ? document.activeElement.closest("li") : null;
  let idx = items.indexOf(current);
  if (e.key === "ArrowDown") { e.preventDefault(); idx = idx < items.length - 1 ? idx + 1 : 0; items[idx].focus(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); idx = idx > 0 ? idx - 1 : items.length - 1; items[idx].focus(); }
  else if (e.key === "Enter") { e.preventDefault(); (current || items[0]).click(); }
});
tagsPanel.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); tagsPanel.hidden = true; $("#tags-trigger").focus(); return; }
  // Enter na busca: se há uma linha "+ Criar 'X'", cria a tag.
  if (e.key === "Enter") {
    const createRow = $("#tags-list").querySelector(".combo-create");
    if (createRow) { e.preventDefault(); createRow.click(); }
  }
});

// Clique fora fecha painéis e menus de linha.
document.addEventListener("click", (e) => {
  if (!$("#project-combo").contains(e.target)) { projectPanel.hidden = true; projectPanel.dataset.screen = "projects"; }
  if (!$("#tags-combo").contains(e.target)) tagsPanel.hidden = true;
  if (!e.target.closest(".entry-row")) document.querySelectorAll(".entry-menu").forEach((m) => m.remove());
});

boot();

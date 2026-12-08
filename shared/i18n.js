// i18n da UI sincronizado com o LOCALE DO APP, não com o do browser.
//
// chrome.i18n.getMessage() resolve contra o idioma do BROWSER e não aceita
// override em runtime. Mas o app expõe o locale do user
// (GET /preferences → locale ∈ {null, "pt-BR", "en"}). Este módulo é uma fina
// camada de tradução por cima dos MESMOS _locales/ que servem o chrome.i18n:
//
//   • "pt-BR" / "en"  → carrega _locales/<code>/messages.json e traduz na mão.
//   • null            → o user nunca escolheu idioma no app; o app renderiza no
//                       default_locale dele (pt-BR, fixo em config/application.rb).
//                       Espelhamos ISSO — a língua EFETIVA do app, não o browser.
//                       (O browser não é referência: o app é. Ver DEFAULT_DIR.)
//
// Fonte de verdade única: os arquivos _locales/. Nada de dicionário duplicado.

// app locale ("pt-BR"/"en"/null) → pasta em _locales/ (mesmos nomes do manifest).
const LOCALE_DIRS = { "pt-BR": "pt_BR", "en": "en" };
// Fallback quando locale é null/desconhecido: o default_locale do app Ponto
// (pt-BR). Assim a extensão sempre reflete a língua EFETIVA do app.
const DEFAULT_DIR = "pt_BR";

// Tag BCP-47 por pasta de _locales/. É o que alimenta o Intl (formatação de
// data/hora), pra que hora/data sigam o MESMO idioma das strings — nunca o do
// browser. Consequência desejada: en → 12h (am/pm), pt-BR → 24h, pelas próprias
// convenções do CLDR (não forçamos hour12 na mão).
const DIR_LOCALES = { pt_BR: "pt-BR", en: "en" };

// Dict do override ativo (null = sem override, cai pro browser via chrome.i18n).
// { key: { message, placeholders } } — o shape cru do messages.json.
let active = null;
// Locale BCP-47 correspondente ao dict ativo. Antes do primeiro applyLocale()
// (boot), null = "deixa o Intl usar o default do browser", igual ao t().
let activeLocale = null;
const cache = new Map(); // dir → dict (carrega cada messages.json uma vez só)

// Substitui $NAME$ pelos args ($1,$2…) exatamente como o chrome.i18n faria.
// entry.placeholders mapeia nome→{content:"$1"}; sem placeholders, texto literal.
function fill(entry, subs) {
  let msg = entry.message;
  const ph = entry.placeholders;
  if (ph) {
    for (const [name, def] of Object.entries(ph)) {
      const idx = Number(String(def.content).replace("$", "")) - 1;
      const val = Array.isArray(subs) ? (subs[idx] ?? "") : (subs ?? "");
      msg = msg.replaceAll(`$${name.toUpperCase()}$`, val);
    }
  }
  return msg;
}

// Tradução síncrona. Com override ativo, usa o dict do app; senão (ou chave
// ausente no dict) cai pro chrome.i18n — mantém o comportamento atual intacto.
export function t(key, subs) {
  if (active && active[key]) return fill(active[key], subs);
  return chrome.i18n.getMessage(key, subs);
}

// Lê o messages.json do locale (fetch do próprio pacote da extensão; páginas de
// extensão têm acesso same-origin aos seus recursos — sem web_accessible_resources).
async function loadDict(dir) {
  if (cache.has(dir)) return cache.get(dir);
  const res = await fetch(chrome.runtime.getURL(`_locales/${dir}/messages.json`));
  const dict = await res.json();
  cache.set(dir, dict);
  return dict;
}

// Aplica o locale das preferências do app. Retorna true se o dict ativo MUDOU
// (chamador re-renderiza os textos); false se nada mudou (evita repaint à toa).
// locale null/desconhecido → DEFAULT_DIR (língua efetiva do app), nunca browser.
export async function applyLocale(prefs) {
  const dir = LOCALE_DIRS[prefs?.locale] || DEFAULT_DIR;
  const dict = await loadDict(dir);
  const changed = active !== dict;
  active = dict;
  activeLocale = DIR_LOCALES[dir] || null;
  return changed;
}

// Locale BCP-47 ativo pro Intl. `undefined` (não `null`) quando não há override:
// é o que os construtores do Intl entendem como "usa o default do ambiente".
export function locale() {
  return activeLocale ?? undefined;
}

// Hora do relógio no locale do app: "09:05"/"14:05" em pt-BR, "9:05 AM"/"2:05 PM"
// em en. O ciclo (12h vs 24h) sai do CLDR pelo locale, não de hour12 na mão.
//
// O padding da hora depende do ciclo, e é por isso que ele é resolvido aqui em
// vez de fixado: em 24h o zero à esquerda é a convenção ("09:05"), em 12h ele é
// errado ("02:05 PM"). `hour: "2-digit"` padda sempre e `numeric` nunca, então
// escolhemos com base no hourCycle que o locale resolveu.
// Cacheado por locale — construir Intl.DateTimeFormat a cada tick do cronômetro
// é caro, e formatClockTime roda em loop.
const timeFmts = new Map();
export function formatTime(date, opts) {
  const key = `${activeLocale}|${opts ? JSON.stringify(opts) : ""}`;
  let fmt = timeFmts.get(key);
  if (!fmt) {
    const loc = locale();
    let resolved = opts;
    if (!resolved) {
      // h23/h24 = relógio de 24h ⇒ padda; h11/h12 ⇒ hora sem zero à esquerda.
      const cycle = new Intl.DateTimeFormat(loc, { hour: "numeric" }).resolvedOptions().hourCycle;
      const pad = cycle === "h23" || cycle === "h24";
      resolved = { hour: pad ? "2-digit" : "numeric", minute: "2-digit" };
    }
    timeFmts.set(key, (fmt = new Intl.DateTimeFormat(loc, resolved)));
  }
  return fmt.format(date);
}

// Data curta no locale do app: "seg., 12 de ago" / "Mon, Aug 12".
const dateFmts = new Map();
export function formatDate(date, opts = { weekday: "short", day: "numeric", month: "short" }) {
  const key = `${activeLocale}|${JSON.stringify(opts)}`;
  let fmt = dateFmts.get(key);
  if (!fmt) dateFmts.set(key, (fmt = new Intl.DateTimeFormat(locale(), opts)));
  return fmt.format(date);
}

// --- Campos editáveis de hora/data --------------------------------------------
//
// Os <input type=time|date|datetime-local> nativos renderizam no locale da UI do
// BROWSER e ignoram tanto `lang` quanto qualquer atributo — não há como forçá-los
// a seguir o locale do app. Como o que manda aqui é a config do app, os campos
// são <input type=text> e estas funções fazem display+parse no locale ativo.
//
// Contrato: o VALOR CANÔNICO que circula no código é sempre "HH:MM" (24h) e
// "YYYY-MM-DD" — o mesmo que os inputs nativos expunham em .value. Só a string
// EXIBIDA muda com o idioma. Assim o resto do popup não sabe que algo mudou.

// 24h? Pergunta ao CLDR pelo locale ativo, em vez de mapear idioma→ciclo na mão.
export function uses24HourClock() {
  const cycle = new Intl.DateTimeFormat(locale(), { hour: "numeric" }).resolvedOptions().hourCycle;
  return cycle === "h23" || cycle === "h24";
}

// "14:05" → "14:05" (pt-BR) | "2:05 PM" (en). Entrada canônica, saída pra exibir.
export function formatTimeValue(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return "";
  return formatTime(new Date(2000, 0, 1, h, m));
}

// Inverso de formatTimeValue: aceita o que o usuário digitar e devolve "HH:MM"
// canônico, ou null se não der pra entender.
//
// Deliberadamente permissivo, porque um campo de texto aceita qualquer coisa e
// digitar hora é chato: "9", "930", "9:30", "9h30", "9.30", "9:30 pm", "21h".
// O sufixo am/pm vale em QUALQUER locale (quem está em pt-BR e digita "9pm" quis
// dizer 21:00); sem sufixo, uma hora solta é lida como está — 24h em pt-BR, e em
// locales 12h idem, já que "14" só pode ser 14h.
export function parseTimeValue(input) {
  const raw = String(input).trim().toLowerCase();
  if (!raw) return null;

  // Sufixo am/pm, com ou sem pontos/espaço ("pm", "p.m.", "PM"). Também cobre as
  // formas que o Intl emite em outros locales (ex.: "a. m." no es-ES).
  let period = null;
  const stripped = raw.replace(/\s*([ap])\.?\s?m\.?\s*$/, (_, p) => { period = p; return ""; }).trim();

  // Separador: ":" (9:30), "h" (9h30), "." (9.30) ou nada (930 / 9).
  // Ordem importa: "930"/"0930" (dígitos colados) tem de ser testado ANTES da
  // forma com separador, senão "930" casa como hora=93. "9h"/"21h" (sufixo sem
  // minutos) conta como hora cheia.
  const m = stripped.match(/^(\d{1,2})(\d{2})$/)     // "930" → 9:30, "0930" → 09:30
    || stripped.match(/^(\d{1,2})\s*[:h.]?\s*(\d{1,2})?$/);
  if (!m) return null;

  let h = Number(m[1]);
  const min = m[2] == null ? 0 : Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || min > 59) return null;

  if (period) {
    if (h < 1 || h > 12) return null;
    if (period === "p" && h !== 12) h += 12;
    if (period === "a" && h === 12) h = 0;         // 12 AM = meia-noite
  }
  if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

// "2026-08-13" → "13/08/2026" (pt-BR) | "8/13/2026" (en).
export function formatDateValue(iso) {
  const [y, mo, d] = String(iso).split("-").map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return "";
  return formatDate(new Date(y, mo - 1, d), { day: "2-digit", month: "2-digit", year: "numeric" });
}

// Ordem dia/mês do locale, perguntada ao Intl (nunca deduzida do idioma): decide
// se "03/04" é 3 de abril ou 4 de março.
function dayBeforeMonth() {
  const parts = new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit", year: "numeric" })
    .formatToParts(new Date(2000, 0, 2));
  return parts.findIndex((p) => p.type === "day") < parts.findIndex((p) => p.type === "month");
}

// Inverso de formatDateValue → "YYYY-MM-DD" canônico, ou null.
// Aceita "13/08/2026", "13-8-26", "13/08" (ano corrente) e o próprio ISO.
export function parseDateValue(input) {
  const raw = String(input).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;      // já canônico

  const nums = raw.split(/[^\d]+/).filter(Boolean).map(Number);
  if (nums.length < 2 || nums.some((n) => !Number.isFinite(n))) return null;

  const [a, b] = nums;
  let dayFirst = dayBeforeMonth();
  // Se a ordem do locale produz um mês impossível mas a invertida não, o usuário
  // claramente digitou na outra ordem ("13/08" num locale mês-primeiro): aceita,
  // em vez de rejeitar uma data que só tem uma leitura válida.
  const monthIn = (v) => v >= 1 && v <= 12;
  const monthByLocale = dayFirst ? b : a;
  const monthIfFlipped = dayFirst ? a : b;
  if (!monthIn(monthByLocale) && monthIn(monthIfFlipped)) dayFirst = !dayFirst;

  const day = dayFirst ? a : b;
  const month = dayFirst ? b : a;
  let year = nums[2] ?? new Date().getFullYear();
  if (year < 100) year += 2000;                          // "26" → 2026

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Rejeita datas que não existem (31/02): o Date "rola" pro mês seguinte.
  const dt = new Date(year, month - 1, day);
  if (dt.getMonth() !== month - 1 || dt.getDate() !== day) return null;

  const pad = (n) => String(n).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

// src/mcp/slackBot/commandParser.ts
//
// Entende comandos curtos mandados ao @FTA no Slack, SEM inteligência
// artificial (custo zero). Exemplos:
//   @FTA criar @Michele revisar extrato FIDC até segunda asap
//   @FTA cria pra mim conciliar Celcoin amanhã às 15h
//   @FTA reprogramar para sexta 10h        (dentro da thread da tarefa)
//   @FTA concluir                          (dentro da thread da tarefa)
//   @FTA cancelar                          (dentro da thread da tarefa)
//   @FTA ajuda

export type ParsedCommand =
  | {
      kind: "create";
      responsible: string | null; // ID do Slack; null = não informado
      title: string;
      term: string | null; // AAAA-MM-DD
      time: string | null; // HH:MM
      urgency: "light" | "asap" | "turbo";
      recurrence: string | null;
      aor: boolean;
      private: boolean;
      backup: string | null;
      copies: string[];
    }
  | { kind: "complete"; taskId: string | null }
  | { kind: "reschedule"; taskId: string | null; term: string | null; time: string | null }
  | { kind: "cancel"; taskId: string | null }
  | { kind: "help" };

const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function strip(s: string) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function isoFromParts(y: number, m: number, d: number) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number) {
  const dt = new Date(`${iso}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function weekdayOf(iso: string) {
  return new Date(`${iso}T12:00:00Z`).getUTCDay(); // 0 = domingo
}

const WEEKDAYS: Array<[RegExp, number]> = [
  [/\bdomingo\b/, 0],
  [/\bsegunda(?:[- ]feira)?\b/, 1],
  [/\bterca(?:[- ]feira)?\b/, 2],
  [/\bquarta(?:[- ]feira)?\b/, 3],
  [/\bquinta(?:[- ]feira)?\b/, 4],
  [/\bsexta(?:[- ]feira)?\b/, 5],
  [/\bsabado\b/, 6],
];

// Cada regra acha um trecho no texto (sem acento, minúsculo) e o remove do título.
type Extract = { value: string; remove: RegExp };

export function extractDate(text: string, todayIso: string): Extract | null {
  const t = strip(text);

  const rel: Array<[RegExp, number]> = [
    [/\b(?:ate |para |pra |p\/ )?depois de amanha\b/, 2],
    [/\b(?:ate |para |pra |p\/ )?amanha\b/, 1],
    [/\b(?:ate |para |pra |p\/ )?hoje\b/, 0],
  ];

  for (const [re, days] of rel) {
    if (re.test(t)) return { value: addDays(todayIso, days), remove: re };
  }

  const full = /\b(?:ate |para |pra |dia |em )?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/;
  const m = t.match(full);

  if (m) {
    const [ty, tm] = todayIso.split("-").map(Number);
    const d = Number(m[1]);
    const mo = Number(m[2]);
    let y = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : ty;
    let iso = isoFromParts(y, mo, d);

    if (iso && !m[3] && iso < todayIso) {
      y += 1;
      iso = isoFromParts(y, mo, d);
    }

    if (iso) return { value: iso, remove: full };
    void tm;
  }

  const dia = /\b(?:ate |para |pra |no |em )?dia (\d{1,2})\b/;
  const md = t.match(dia);

  if (md) {
    const [ty, tm] = todayIso.split("-").map(Number);
    const d = Number(md[1]);
    let iso = isoFromParts(ty, tm, d);

    if (!iso || iso < todayIso) {
      const ny = tm === 12 ? ty + 1 : ty;
      const nm = tm === 12 ? 1 : tm + 1;
      iso = isoFromParts(ny, nm, d);
    }

    if (iso) return { value: iso, remove: dia };
  }

  for (const [re, wd] of WEEKDAYS) {
    const full = new RegExp(`\\b(?:ate |para |pra |p\\/ |na |no |nessa |nesta |proxima |proximo )*${re.source.replace(/^\\b/, "")}`);
    if (re.test(t)) {
      const today = weekdayOf(todayIso);
      let diff = (wd - today + 7) % 7;
      if (diff === 0) diff = 7;
      return { value: addDays(todayIso, diff), remove: full };
    }
  }

  return null;
}

export function extractTime(text: string): Extract | null {
  const t = strip(text);
  const re = /\b(?:as |a partir das |ate as )?(\d{1,2})(?:h(\d{2})?|:(\d{2}))(?:min)?\b/;
  const m = t.match(re);

  if (!m) return null;

  const h = Number(m[1]);
  const min = Number(m[2] ?? m[3] ?? 0);

  if (h > 23 || min > 59) return null;

  return { value: `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`, remove: re };
}

const URGENCY: Array<[RegExp, "light" | "asap" | "turbo"]> = [
  [/\b(?:urgencia )?turbo\b/, "turbo"],
  [/\b(?:urgencia )?(?:asap|urgente)\b/, "asap"],
  [/\b(?:urgencia )?light\b/, "light"],
];

const RECURRENCE: Array<[RegExp, string]> = [
  [/\b(?:todo dia|todos os dias|diaria|diariamente|recorrencia diaria)\b/, "daily"],
  [/\b(?:toda semana|todas as semanas|semanal|semanalmente)\b/, "weekly"],
  [/\b(?:quinzenal|quinzenalmente)\b/, "biweekly"],
  [/\b(?:todo mes|todos os meses|mensal|mensalmente)\b/, "monthly"],
  [/\b(?:trimestral|trimestralmente)\b/, "quarterly"],
  [/\b(?:semestral|semestralmente)\b/, "semiannual"],
  [/\b(?:anual|anualmente)\b/, "annual"],
];

// Remove do texto original o mesmo trecho achado na versão sem acento.
function removeMatch(original: string, re: RegExp) {
  const plain = strip(original);
  const m = plain.match(re);
  if (!m || m.index === undefined) return original;
  return original.slice(0, m.index) + " " + original.slice(m.index + m[0].length);
}

const CREATE_VERBS = /^\s*(?:por favor\s+)?(?:criar|cria|crie|cria uma|criar uma|nova|novo|abrir|abre|delegar|delega|delegue|registrar|registra)\b(?:\s+(?:uma|um))?(?:\s+(?:tarefa|atividade|task|aor))?/;
const COMPLETE_VERBS = /^\s*(?:concluir|conclui|conclua|concluida|concluido|finalizar|finaliza|feito|feita|done|marcar como concluida)\b/;
const RESCHEDULE_VERBS = /^\s*(?:reprogramar|reprograma|reprograme|adiar|adia|remarcar|remarca|mudar (?:o )?prazo|muda (?:o )?prazo|novo prazo)\b/;
const CANCEL_VERBS = /^\s*(?:cancelar|cancela|cancele)\b/;
const HELP = /^\s*(?:ajuda|help|\?|comandos|como (?:usar|funciona))\s*$/;

export function parseCommand(rawText: string, args: { botUserId: string | null; authorId: string; todayIso: string }): ParsedCommand {
  // tira a menção ao próprio FTA
  let text = rawText.replace(MENTION_RE, (all, id) => (id === args.botUserId ? " " : all)).trim();
  const plain = strip(text.replace(MENTION_RE, "@pessoa"));
  const taskIdInText = text.match(UUID_RE)?.[0] ?? null;

  if (!plain.trim() || HELP.test(plain)) return { kind: "help" };

  if (COMPLETE_VERBS.test(plain)) return { kind: "complete", taskId: taskIdInText };
  if (CANCEL_VERBS.test(plain)) return { kind: "cancel", taskId: taskIdInText };

  if (RESCHEDULE_VERBS.test(plain)) {
    return {
      kind: "reschedule",
      taskId: taskIdInText,
      term: extractDate(text, args.todayIso)?.value ?? null,
      time: extractTime(text)?.value ?? null,
    };
  }

  // ----- criação (padrão) -----
  const isAor = /\baor\b/.test(plain);
  const isPrivate = /\b(?:privada|privado|particular)\b/.test(plain);

  // backup e cópias: "backup @x", "cc @y @z", "copia @y"
  let backup: string | null = null;
  const copies: string[] = [];

  text = text.replace(/\bbackup\s*:?\s*<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/i, (_all, id) => {
    backup = id;
    return " ";
  });

  text = text.replace(
    /\b(?:cc|c\/c|c[oó]pia(?:s)?(?: para)?)\s*:?\s*((?:<@[UW][A-Z0-9]+(?:\|[^>]*)?>[\s,e]*)+)/i,
    (_all, group: string) => {
      for (const m of group.matchAll(MENTION_RE)) copies.push(m[1]);
      return " ";
    }
  );

  // responsável: primeira menção que sobrou, ou "pra mim"
  let responsible: string | null = null;
  const firstMention = text.match(new RegExp(MENTION_RE.source));

  if (firstMention) {
    responsible = firstMention[1];
    text = text.replace(
      new RegExp(`(?:\\b(?:para|pra|p\\/|pro|ao|a)\\s+)?${firstMention[0].replace(/[|]/g, "\\|")}`, "i"),
      " "
    );
  } else if (/\b(?:pra mim|para mim|p\/ mim)\b/.test(strip(text))) {
    responsible = args.authorId;
    text = removeMatch(text, /\b(?:pra mim|para mim|p\/ mim)\b/);
  }

  const date = extractDate(text, args.todayIso);
  if (date) text = removeMatch(text, date.remove);

  const time = extractTime(text);
  if (time) text = removeMatch(text, time.remove);

  let urgency: "light" | "asap" | "turbo" = "light";
  for (const [re, value] of URGENCY) {
    if (re.test(strip(text))) {
      urgency = value;
      text = removeMatch(text, re);
      break;
    }
  }

  let recurrence: string | null = null;
  for (const [re, value] of RECURRENCE) {
    if (re.test(strip(text))) {
      recurrence = value;
      text = removeMatch(text, re);
      break;
    }
  }

  text = removeMatch(text, CREATE_VERBS);
  text = removeMatch(text, /\baor\b/);
  text = removeMatch(text, /\b(?:privada|privado|particular)\b/);

  const title = text
    .replace(MENTION_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:;-]*(?:(?:para|pra|de|que|uma|um|a|o)\s+)*/i, "")
    .replace(/\s*(?:ate|até|para|pra|com|e)\s*$/i, "")
    .replace(/[\s,.:;-]+$/, "")
    .trim();

  return {
    kind: "create",
    responsible,
    title: title ? title.charAt(0).toUpperCase() + title.slice(1) : "",
    term: isAor ? null : date?.value ?? null,
    time: isAor ? null : time?.value ?? null,
    urgency,
    recurrence: isAor ? null : recurrence,
    aor: isAor,
    private: isPrivate,
    backup,
    copies,
  };
}

export const HELP_TEXT = [
  "*Como usar o FTA aqui no Slack:*",
  "• *Criar/delegar:* `@FTA criar @pessoa o que precisa ser feito até segunda asap`",
  "   – prazo: hoje, amanhã, segunda…sexta, 21/12, dia 21 • horário: às 15h • urgência: light, asap, turbo",
  "   – extras: `todo dia` / `semanal` / `mensal`, `aor`, `privada`, `backup @pessoa`, `cc @pessoa`",
  "   – sem pessoa = pergunto; `pra mim` = para você mesmo. Sem título, uso a mensagem que abriu a thread.",
  "• *Na thread da tarefa:* `@FTA concluir`, `@FTA reprogramar para sexta 10h`, `@FTA cancelar`",
  "• Também dá para usar o atalho *Criar tarefa no FTA* no menu ⋮ de qualquer mensagem.",
  "Antes de executar, sempre mostro um resumo com o botão *Confirmar*.",
].join("\n");

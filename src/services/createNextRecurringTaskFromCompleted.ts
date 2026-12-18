// src/services/createNextRecurringTaskFromCompleted.ts
import { prisma } from "../lib/prisma";
import { Recurrence } from "../generated/prisma/enums";
import { syncCalendarEventForTask } from "./googleCalendar";

const SAFE_UTC_HOUR = 3;

function toIsoFromDateUTC(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function toSafeUtcDateFromIso(dateIso: string): Date {
  return new Date(`${dateIso}T${String(SAFE_UTC_HOUR).padStart(2, "0")}:00:00.000Z`);
}

// "Hoje" no fuso de São Paulo (toISOString usa UTC: depois das 21h já seria amanhã)
function todayIsoSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addMonthsClampedUTC(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const day = date.getUTCDate();

  const targetMonth = m + months;
  const firstOfTarget = new Date(Date.UTC(y, targetMonth, 1, SAFE_UTC_HOUR, 0, 0));
  const lastDayTargetMonth = new Date(Date.UTC(y, targetMonth + 1, 0, SAFE_UTC_HOUR, 0, 0)).getUTCDate();

  const clampedDay = Math.min(day, lastDayTargetMonth);
  return new Date(
    Date.UTC(firstOfTarget.getUTCFullYear(), firstOfTarget.getUTCMonth(), clampedDay, SAFE_UTC_HOUR, 0, 0)
  );
}

function addDaysUTC(date: Date, days: number): Date {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}
function moveToNextWeekdayUTC(date: Date): Date {
  const d = new Date(date.getTime());

  while (
    d.getUTCDay() === 0 ||
    d.getUTCDay() === 6
  ) {
    d.setUTCDate(d.getUTCDate() + 1);
  }

  return d;
}

function moveToPreviousWeekdayUTC(date: Date): Date {
  const d = new Date(date.getTime());

  while (
    d.getUTCDay() === 0 ||
    d.getUTCDay() === 6
  ) {
    d.setUTCDate(d.getUTCDate() - 1);
  }

  return d;
}
function nextTermFromRecurrence(base: Date, recurrence: Recurrence): Date {
  switch (recurrence) {
    case "daily":
      return addDaysUTC(base, 1);
    case "weekly":
      return addDaysUTC(base, 7);
    case "biweekly":
      return addDaysUTC(base, 14);
    case "monthly":
      return addMonthsClampedUTC(base, 1);
    case "quarterly":
      return addMonthsClampedUTC(base, 3);
    case "semiannual":
      return addMonthsClampedUTC(base, 6);
    case "annual":
      return addMonthsClampedUTC(base, 12);
    default:
      return base;
  }
}

/**
 * Calcula a âncora e o prazo efetivo da próxima instância.
 * Garante que o prazo nunca fique antes de "hoje" (todayIso, fuso SP).
 */
export function computeNextRecurrence(base: Date, recurrence: Recurrence, todayIso: string) {
  let nextAnchor =
    nextTermFromRecurrence(
      base,
      recurrence
    );

  /*
   * Data efetiva em que a tarefa ficará disponível.
   *
   * Daily:
   * sábado/domingo -> próximo dia útil.
   *
   * Demais recorrências:
   * sábado/domingo -> dia útil anterior.
   */

  const effectiveTerm = (anchor: Date) => {
    if (recurrence === "daily") return moveToNextWeekdayUTC(anchor);

    const previous = moveToPreviousWeekdayUTC(anchor);

    // Se recuar para o dia útil anterior cair no passado (ex.: âncora no
    // domingo e hoje é sábado), usa o próximo dia útil em vez de pular um ciclo.
    if (toIsoFromDateUTC(previous) < todayIso && toIsoFromDateUTC(anchor) >= todayIso) {
      return moveToNextWeekdayUTC(anchor);
    }

    return previous;
  };

  let nextTerm = effectiveTerm(nextAnchor);

  // ✅ Nunca cria a próxima instância com data passada.
  // Ex.: mensal do dia 05 concluída com atraso no dia 18 -> a "próxima" (05)
  // já passou; pula para a seguinte, mantendo o mesmo ritmo da recorrência.

  for (let i = 0; i < 400 && toIsoFromDateUTC(nextTerm) < todayIso; i++) {
    nextAnchor = nextTermFromRecurrence(nextAnchor, recurrence);
    nextTerm = effectiveTerm(nextAnchor);
  }

  if (toIsoFromDateUTC(nextTerm) < todayIso) {
    // segurança extra (não deveria acontecer)
    nextTerm = moveToNextWeekdayUTC(toSafeUtcDateFromIso(todayIso));
  }


  return { nextAnchor, nextTerm };
}

export async function createNextRecurringTaskFromCompleted(args: { completedTaskId: string }) {
  const completed = await prisma.task.findUnique({
    where: { id: args.completedTaskId },
    select: {
      id: true,
      title: true,
      description: true,
      notionProcessUrl: true,
      delegation: true,
      delegationEmail: true,
      responsible: true,
      responsibleEmail: true,
      backupResponsible: true,
      backupResponsibleEmail: true,
      backupActive: true,
      backupOriginalResponsible: true,
      backupOriginalResponsibleEmail: true,
      backupActivatedAt: true,
      term: true,
      recurrenceAnchor: true,
      deadlineTime: true,
      recurrence: true,
      processId: true,
      dependsOnId: true,
      urgency: true,
      reminderMode: true,
      turboPreviousDay: true,
      turboStartTime: true,
      calendarPrivate: true,
      carbonCopies: { select: { slackUserId: true, email: true } },
    },
  });

  if (!completed?.recurrence) return null;

  const recurrence = completed.recurrence as Recurrence;

  // base: se a task tinha term, usa; senão usa "hoje"
  const base =
    recurrence === "daily"
      ? (
        completed.term ??
        toSafeUtcDateFromIso(todayIsoSaoPaulo())
      )
      : (
        completed.recurrenceAnchor ??
        completed.term ??
        toSafeUtcDateFromIso(todayIsoSaoPaulo())
      );
  /*
 * Data teórica da próxima recorrência.
 *
 * IMPORTANTE:
 * essa data continua sendo a âncora da recorrência,
 * mesmo quando o prazo precisar ser ajustado
 * por cair no fim de semana.
 */
  const { nextAnchor, nextTerm } = computeNextRecurrence(base, recurrence, todayIsoSaoPaulo());

  const nextAnchorIso =
    toIsoFromDateUTC(nextAnchor);

  const nextTermIso =
    toIsoFromDateUTC(nextTerm);

  const nextAnchorSafeDate =
    toSafeUtcDateFromIso(nextAnchorIso);

  const nextTermSafeDate =
    toSafeUtcDateFromIso(nextTermIso);

  // ✅ Anti-duplicação:
  // se já existe uma próxima instância com a mesma recurrenceAnchor, não cria outra.
  const existing = await prisma.task.findFirst({
    where: {
      status: { notIn: ["done", "cancelled"] },
      recurrence: completed.recurrence as any,
      recurrenceAnchor: nextAnchorSafeDate,
      responsible: completed.responsible,
      title: completed.title,
      processId: completed.processId ?? null,
      // se quiser ficar ainda mais preciso, pode descomentar:
      // delegation: completed.delegation ?? null,
    },
    select: {
      id: true,
      title: true,
      term: true,
      deadlineTime: true,
      responsible: true,
      delegation: true,
      carbonCopies: { select: { slackUserId: true } },
    },
  });

  if (existing) {
    return {
      id: existing.id,
      title: existing.title,
      term: existing.term ?? null,
      deadlineTime: existing.deadlineTime ?? null,
      responsible: existing.responsible,
      delegation: existing.delegation ?? null,
      carbonCopiesSlackIds: existing.carbonCopies.map((c) => c.slackUserId),
    };
  }



  const nextTask = await prisma.task.create({
    data: {
      title: completed.title,
      description: completed.description,
      notionProcessUrl: completed.notionProcessUrl ?? null,
      delegation: completed.delegation ?? null,
      delegationEmail: completed.delegationEmail ?? null,
      responsible: completed.responsible,
      responsibleEmail: completed.responsibleEmail ?? null,

      backupResponsible:
        completed.backupResponsible ?? null,

      backupResponsibleEmail:
        completed.backupResponsibleEmail ?? null,

      backupActive:
        completed.backupActive,

      backupOriginalResponsible:
        completed.backupOriginalResponsible ?? null,

      backupOriginalResponsibleEmail:
        completed.backupOriginalResponsibleEmail ?? null,

      backupActivatedAt:
        completed.backupActivatedAt ?? null,

      term: nextTermSafeDate,
      deadlineTime: completed.deadlineTime ?? null,

      status: "pending",
      recurrence: completed.recurrence as any,
      recurrenceAnchor: nextAnchorSafeDate,

      urgency: completed.urgency as any,
      reminderMode: (completed as any).reminderMode ?? "until",

      turboPreviousDay: (completed as any).turboPreviousDay ?? false,
      turboStartTime: (completed as any).turboStartTime ?? null,

      processId: completed.processId ?? null,
      dependsOnId: completed.dependsOnId ?? null,

      calendarPrivate: (completed as any).calendarPrivate ?? false,

      carbonCopies: completed.carbonCopies.length
        ? {
          createMany: {
            data: completed.carbonCopies.map((c) => ({
              slackUserId: c.slackUserId,
              email: c.email ?? null,
            })),
            skipDuplicates: true,
          },
        }
        : undefined,
    },
    select: {
      id: true,
      title: true,
      term: true,
      deadlineTime: true,
      responsible: true,
      delegation: true,
      carbonCopies: { select: { slackUserId: true } },
    },
  });


  // calendário do novo
  void syncCalendarEventForTask(nextTask.id).catch((e) => {
    console.error("[calendar] failed to create/sync event for next recurring task:", nextTask.id, e);
  });

  return {
    id: nextTask.id,
    title: nextTask.title,
    term: nextTask.term ?? null,
    deadlineTime: nextTask.deadlineTime ?? null,
    responsible: nextTask.responsible,
    delegation: nextTask.delegation ?? null,
    carbonCopiesSlackIds: nextTask.carbonCopies.map((c) => c.slackUserId),
  };
}

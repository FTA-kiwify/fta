// src/mcp/actions/taskActions.ts
//
// Ações de escrita do MCP. Cada função repete exatamente o que as rotas
// do portal fazem (POST /portal/tasks/create, /reschedule, /complete,
// /cancel): mesmos services, mesmas regras e as mesmas notificações no
// Slack, no Google Calendar e na Home do Slack.
//
// Não alteramos o portal: se a regra mudar lá, mude aqui também.

import type { WebClient } from "@slack/web-api";
import { prisma } from "../../lib/prisma";
import { createTaskService } from "../../services/createTaskService";
import { syncTaskParticipantEmails } from "../../services/syncTaskParticipantEmails";
import {
  deleteCalendarEventForTask,
  syncCalendarEventForTask,
} from "../../services/googleCalendar";
import { notifyTaskCreated } from "../../services/notifyTaskCreated";
import { publishHome } from "../../services/publishHome";
import { completeTaskFlow } from "../../services/completeTaskFlow";
import { rescheduleTaskService } from "../../services/rescheduleTaskService";
import { updateTaskOpenMessage } from "../../services/updateTaskOpenMessage";
import { notifyTaskRescheduledGroup } from "../../services/notifyTaskRescheduledGroup";
import { notifyTaskCanceledGroup } from "../../services/notifyTaskCanceledGroup";
import { markTaskOpenMessageAsCanceled } from "../../services/markTaskOpenMessageAsCanceled";
import { openQuestionThread } from "../../services/openThread";
import {
  McpActionError,
  todayIsoSaoPaulo,
  validateCreateTask,
  type CreateTaskInput,
} from "./validation";

export { McpActionError, type CreateTaskInput };

type Logger = {
  error: (obj: unknown, msg?: string) => void;
};

function formatDateBRFromIso(iso: string) {
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

async function refreshHomes(slack: WebClient, userIds: Iterable<string | null | undefined>) {
  const unique = Array.from(new Set(Array.from(userIds).filter(Boolean) as string[]));
  await Promise.allSettled(unique.map(id => publishHome(slack, id)));
}

// ------------------------------------------------------------------
// Criar tarefa (igual a POST /portal/tasks/create)
// ------------------------------------------------------------------

export async function createTaskAction(
  slack: WebClient,
  input: CreateTaskInput,
  log: Logger
) {
  validateCreateTask(input);

  const task = await createTaskService({
    title: input.title.trim(),
    description: input.description?.trim() ? input.description.trim() : undefined,
    notionProcessUrl: null,
    delegation: input.actorSlackId,
    responsible: input.responsible,
    backupResponsible: input.backupResponsible ?? null,
    term: input.term ? new Date(`${input.term}T03:00:00.000Z`) : null,
    deadlineTime: input.deadlineTime || null,
    recurrence: input.recurrence || null,
    dependsOnId: null,
    urgency: input.urgency || "light",
    taskType: input.taskType || "normal",
    reminderMode: "until",
    turboPreviousDay: false,
    turboStartTime: null,
    processId: null,
    carbonCopies: input.carbonCopies ?? [],
    calendarPrivate: input.calendarPrivate ?? false,
  });

  const carbonCopies: string[] =
    (task as any).carbonCopies?.map((copy: any) => copy.slackUserId) ?? [];

  try {
    await syncTaskParticipantEmails({
      slack,
      taskId: task.id,
      delegationSlackId: input.actorSlackId,
      responsibleSlackId: task.responsible,
      backupResponsibleSlackId: task.backupResponsible ?? null,
      carbonCopiesSlackIds: carbonCopies,
    });

    await syncCalendarEventForTask(task.id);
  } catch (error) {
    log.error({ error, taskId: task.id }, "[MCP_CREATE_TASK] email/calendar sync failed");
  }

  if (input.taskType !== "on_demand") {
    try {
      await notifyTaskCreated({
        slack,
        taskId: task.id,
        createdBy: input.actorSlackId,
        taskTitle: task.title,
        responsible: task.responsible,
        carbonCopies,
        term: task.term,
        deadlineTime: (task as any).deadlineTime ?? null,
      });
    } catch (error) {
      log.error({ error, taskId: task.id }, "[MCP_CREATE_TASK] notify failed");
    }
  }

  await refreshHomes(slack, [input.actorSlackId, task.responsible, task.delegation, ...carbonCopies]);

  return { taskId: task.id, title: task.title };
}

// ------------------------------------------------------------------
// Concluir (igual a POST /portal/tasks/complete)
// ------------------------------------------------------------------

export async function completeTaskAction(
  slack: WebClient,
  args: { actorSlackId: string; taskId: string }
) {
  const result = await completeTaskFlow({
    slack,
    taskIds: [args.taskId],
    requesterSlackId: args.actorSlackId,
  });

  if (result.onDemandIds.length) {
    throw new McpActionError("Tarefas AOR não podem ser concluídas.");
  }

  if (!result.completedIds.length) {
    throw new McpActionError(
      "Você não tem permissão para concluir esta tarefa (ou ela já está fechada)."
    );
  }

  return {
    completed: result.completedIds,
    nextCreated: result.nextCreatedIds,
  };
}

// ------------------------------------------------------------------
// Reprogramar (igual a POST /portal/tasks/reschedule)
// ------------------------------------------------------------------

export async function rescheduleTaskAction(
  slack: WebClient,
  args: { actorSlackId: string; taskId: string; newDateIso: string; newTime?: string | null },
  log: Logger
) {
  const taskId = args.taskId.trim();
  const newDateIso = args.newDateIso.trim();
  const newTime = args.newTime?.trim() || null;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(newDateIso)) {
    throw new McpActionError("Nova data deve estar no formato AAAA-MM-DD.");
  }

  if (newTime && !/^\d{2}:\d{2}$/.test(newTime)) {
    throw new McpActionError("Horário deve estar no formato HH:MM.");
  }

  if (newDateIso < todayIsoSaoPaulo()) {
    throw new McpActionError("Não é permitido reprogramar para uma data passada.");
  }

  const before = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      title: true,
      term: true,
      status: true,
      taskType: true,
      responsible: true,
      delegation: true,
    },
  });

  if (!before) {
    throw new McpActionError("Tarefa não encontrada.");
  }

  if (before.status === "done" || before.status === "cancelled") {
    throw new McpActionError("Esta tarefa não pode ser reprogramada.");
  }

  if (before.taskType === "on_demand") {
    throw new McpActionError("Tarefas AOR não possuem prazo para reprogramar.");
  }

  if (before.responsible !== args.actorSlackId && before.delegation !== args.actorSlackId) {
    throw new McpActionError(
      "Apenas o responsável ou quem delegou a tarefa pode reprogramá-la."
    );
  }

  await rescheduleTaskService({
    taskId,
    requesterSlackId: args.actorSlackId,
    newDateIso,
    newTime,
  });

  // Efeitos externos: não impedem o sucesso da operação.
  try {
    await syncCalendarEventForTask(taskId);
  } catch (error) {
    log.error({ error, taskId }, "[MCP_RESCHEDULE] calendar sync failed");
  }

  try {
    await updateTaskOpenMessage(slack, taskId);
  } catch (error) {
    log.error({ error, taskId }, "[MCP_RESCHEDULE] updateTaskOpenMessage failed");
  }

  const after = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      responsible: true,
      backupResponsible: true,
      delegation: true,
      slackOpenChannelId: true,
      slackOpenMessageTs: true,
      carbonCopies: { select: { slackUserId: true } },
    },
  });

  if (after) {
    const br = formatDateBRFromIso(newDateIso);
    const newDateBr = newTime ? `${br} às ${newTime}` : br;

    const thread = (async () => {
      if (!after.slackOpenChannelId || !after.slackOpenMessageTs) {
        return;
      }

      const fromIso = before.term ? before.term.toISOString().slice(0, 10) : null;
      const oldBr = fromIso ? formatDateBRFromIso(fromIso) : null;

      const text = oldBr
        ? `📅 Prazo reprogramado por <@${args.actorSlackId}>: *${after.title}* de *${oldBr}* para *${newDateBr}*.`
        : `📅 Prazo reprogramado por <@${args.actorSlackId}>: *${after.title}* para *${newDateBr}*.`;

      await slack.chat.postMessage({
        channel: after.slackOpenChannelId,
        thread_ts: after.slackOpenMessageTs,
        text,
      });
    })();

    const results = await Promise.allSettled([
      notifyTaskRescheduledGroup({
        slack,
        actorSlackId: args.actorSlackId,
        responsibleSlackId: after.responsible,
        backupResponsibleSlackId: after.backupResponsible ?? null,
        delegationSlackId: after.delegation ?? null,
        carbonCopiesSlackIds: after.carbonCopies.map(cc => cc.slackUserId),
        taskTitle: after.title,
        newDateBr,
      }),
      thread,
      refreshHomes(slack, [
        after.responsible,
        after.delegation,
        ...after.carbonCopies.map(cc => cc.slackUserId),
      ]),
    ]);

    for (const r of results) {
      if (r.status === "rejected") {
        log.error({ error: r.reason, taskId }, "[MCP_RESCHEDULE] side-effect failed");
      }
    }
  }

  return { taskId, title: before.title, newDateIso, newTime };
}

// ------------------------------------------------------------------
// Cancelar (igual a POST /portal/tasks/cancel)
// ------------------------------------------------------------------

export async function cancelTaskAction(
  slack: WebClient,
  args: { actorSlackId: string; taskId: string }
) {
  const task = await prisma.task.findFirst({
    where: {
      id: args.taskId,
      delegation: args.actorSlackId,
      status: { notIn: ["done", "cancelled"] },
    },
    select: {
      id: true,
      title: true,
      responsible: true,
      backupResponsible: true,
      delegation: true,
      carbonCopies: { select: { slackUserId: true } },
    },
  });

  if (!task) {
    throw new McpActionError(
      "Apenas tarefas delegadas por você e ainda abertas podem ser canceladas."
    );
  }

  await Promise.allSettled([
    notifyTaskCanceledGroup({
      slack,
      canceledBySlackId: args.actorSlackId,
      responsibleSlackId: task.responsible,
      delegationSlackId: task.delegation,
      backupResponsibleSlackId: task.backupResponsible ?? null,
      carbonCopiesSlackIds: task.carbonCopies.map(copy => copy.slackUserId),
      taskTitle: task.title,
    }),
  ]);

  await Promise.allSettled([
    markTaskOpenMessageAsCanceled({
      slack,
      taskId: task.id,
      taskTitle: task.title,
      canceledBySlackId: args.actorSlackId,
    }),
  ]);

  await Promise.allSettled([deleteCalendarEventForTask(task.id)]);

  await prisma.taskAuditLog.create({
    data: {
      taskId: task.id,
      action: "TASK_CANCELLED",
      actorSlackId: args.actorSlackId,
    },
  });

  await prisma.task.updateMany({
    where: { id: task.id, delegation: args.actorSlackId },
    data: { status: "cancelled" },
  });

  await refreshHomes(slack, [
    args.actorSlackId,
    task.responsible,
    ...task.carbonCopies.map(copy => copy.slackUserId),
  ]);

  return { taskId: task.id, title: task.title };
}

/**
 * Mesmo comportamento do botão "Abrir thread" do Slack: abre um grupo com o FTA
 * e os envolvidos na tarefa e cria a thread. Opcionalmente já manda uma
 * mensagem de quem pediu dentro da thread.
 */
export async function openThreadAction(
  slack: WebClient,
  args: { actorSlackId: string; taskId: string; message?: string | null }
) {
  const { channelId, ts } = await openQuestionThread({
    slack,
    taskId: args.taskId,
    requestedBy: args.actorSlackId,
  });

  const message = (args.message ?? "").trim();
  if (message && ts) {
    await slack.chat.postMessage({
      channel: channelId,
      thread_ts: ts,
      text: `<@${args.actorSlackId}>: ${message}`,
    });
  }

  let link: string | null = null;
  if (ts) {
    try {
      const r = await slack.chat.getPermalink({ channel: channelId, message_ts: ts });
      link = (r as any)?.permalink ?? null;
    } catch {
      link = null;
    }
  }

  return { channelId, ts, link };
}

// src/mcp/tools/readTools.ts
//
// Ferramentas de CONSULTA do MCP (versão 1).
// Só leem dados, usando os mesmos services do portal e as mesmas
// regras de acesso. Nenhuma delas altera tarefa, manda mensagem
// ou mexe no Google Calendar.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDashboardData } from "../../services/portal/dashboardService";
import { getDashboardTaskList } from "../../services/portal/dashboardTaskListService";
import { getDelegatedTaskList } from "../../services/portal/delegatedTaskListService";
import { getTaskDetails } from "../../services/portal/taskDetailsService";
import { canAccessTask } from "../../services/portal/portalAccessService";
import { resolveManySlackNames } from "../../services/slackUserLookup";

export type McpUser = {
  slackUserId: string;
  name: string;
  email: string | null;
};

export type ReadToolDeps = {
  getDashboardData: typeof getDashboardData;
  getDashboardTaskList: typeof getDashboardTaskList;
  getDelegatedTaskList: typeof getDelegatedTaskList;
  getTaskDetails: typeof getTaskDetails;
  canAccessTask: (viewer: string, taskId: string) => Promise<boolean>;
  resolveNames: (ids: string[]) => Promise<Record<string, string>>;
  baseUrl: string;
};

export const defaultReadToolDeps = (baseUrl: string): ReadToolDeps => ({
  getDashboardData,
  getDashboardTaskList,
  getDelegatedTaskList,
  getTaskDetails,
  canAccessTask: (viewer, taskId) => canAccessTask(viewer, taskId),
  resolveNames: resolveManySlackNames,
  baseUrl,
});

const URGENCIA: Record<string, string> = {
  light: "light",
  asap: "asap",
  turbo: "turbo",
};

const FILTROS = {
  pendentes: "pending",
  hoje: "today",
  turbo: "turbo",
  concluidas_hoje: "completed",
} as const;

type Filtro = keyof typeof FILTROS;

const filtroSchema = z
  .enum(["pendentes", "hoje", "turbo", "concluidas_hoje"])
  .default("pendentes")
  .describe(
    "pendentes = todas em aberto; hoje = vencem hoje; turbo = urgência turbo; concluidas_hoje = concluídas hoje"
  );

// Datas do FTA ficam gravadas como meia-noite de São Paulo.
export function formatDateSaoPaulo(value: Date | string | null | undefined) {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function todaySaoPaulo() {
  return formatDateSaoPaulo(new Date())!;
}

type TaskRow = {
  id: string;
  title: string;
  status?: string;
  term?: Date | null;
  deadlineTime?: string | null;
  urgency?: string;
  taskType?: string;
  recurrence?: string | null;
  responsible?: string;
  delegation?: string | null;
};

function toolText(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export async function formatTaskRows(
  rows: TaskRow[],
  deps: Pick<ReadToolDeps, "resolveNames" | "baseUrl">
) {
  const ids = rows.flatMap(r => [r.responsible ?? "", r.delegation ?? ""]);
  const names = await deps.resolveNames(ids.filter(Boolean));
  const today = todaySaoPaulo();

  return rows.map(r => {
    const prazo = formatDateSaoPaulo(r.term ?? null);

    return {
      id: r.id,
      titulo: r.title,
      prazo,
      horario: r.deadlineTime ?? null,
      atrasada:
        r.status === "pending" && r.taskType !== "on_demand" && !!prazo && prazo < today,
      urgencia: r.urgency ? URGENCIA[r.urgency] ?? r.urgency : null,
      tipo: r.taskType === "on_demand" ? "AOR (sob demanda)" : "normal",
      // O painel não traz a recorrência; nesse caso o campo é omitido
      // (use fta_ver_tarefa para ver o detalhe).
      ...(r.recurrence !== undefined
        ? { recorrencia: r.recurrence && r.recurrence !== "none" ? r.recurrence : null }
        : {}),
      status: r.status ?? null,
      responsavel: r.responsible ? names[r.responsible] ?? r.responsible : null,
      delegada_por: r.delegation ? names[r.delegation] ?? r.delegation : null,
      link: `${deps.baseUrl}/portal/tasks/${r.id}`,
    };
  });
}

// A lista "concluídas hoje" vem do log de auditoria, com a tarefa dentro.
function normalizeRows(raw: unknown[]): TaskRow[] {
  return raw.map((item: any) => (item && item.task ? item.task : item));
}

export function registerReadTools(
  server: McpServer,
  user: McpUser,
  deps: ReadToolDeps
) {
  server.registerTool(
    "fta_quem_sou_eu",
    {
      title: "Quem sou eu no FTA",
      description:
        "Mostra com qual colaborador do Slack/FTA esta conexão está autenticada.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      toolText({
        nome: user.name,
        email: user.email,
        slack_user_id: user.slackUserId,
        portal: `${deps.baseUrl}/portal`,
      })
  );

  server.registerTool(
    "fta_meu_painel",
    {
      title: "Meu painel do FTA",
      description:
        "Resumo do painel do usuário: quantas tarefas pendentes, de hoje, turbo e concluídas hoje, e as próximas tarefas.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const data = await deps.getDashboardData(user.slackUserId);

      const proximas = await formatTaskRows(
        data.upcomingTasks.map(t => ({
          id: t.id,
          title: t.title,
          status: "pending",
          term: t.term,
          deadlineTime: t.deadlineTime,
          urgency: t.urgency,
          taskType: t.taskType,
          recurrence: t.recurrence ?? null,
          responsible: t.responsibleSlackId,
          delegation: t.delegatedBySlackId,
        })),
        deps
      );

      return toolText({
        usuario: data.userName,
        hoje: todaySaoPaulo(),
        totais: {
          pendentes: data.pendingTasks,
          vencem_hoje: data.todayTasks,
          turbo: data.turboTasks,
          concluidas_hoje: data.completedTodayTasks,
        },
        proximas_tarefas: proximas,
        concluidas_hoje: data.completedToday.map(t => ({
          id: t.id,
          titulo: t.title,
          urgencia: t.urgency,
          concluida_em: t.completedAt,
        })),
      });
    }
  );

  server.registerTool(
    "fta_listar_minhas_tarefas",
    {
      title: "Listar minhas tarefas",
      description:
        "Lista as tarefas em que o usuário é o responsável. Use o filtro para ver pendentes, de hoje, turbo ou concluídas hoje.",
      inputSchema: { filtro: filtroSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ filtro }) => {
      const key = (filtro ?? "pendentes") as Filtro;
      const rows = normalizeRows(
        (await deps.getDashboardTaskList(user.slackUserId, FILTROS[key])) as unknown[]
      );

      return toolText({
        filtro: key,
        total: rows.length,
        tarefas: await formatTaskRows(rows, deps),
      });
    }
  );

  server.registerTool(
    "fta_listar_tarefas_delegadas",
    {
      title: "Listar tarefas que eu deleguei",
      description:
        "Lista as tarefas que o usuário delegou para outras pessoas (não inclui as que criou para si mesmo).",
      inputSchema: { filtro: filtroSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ filtro }) => {
      const key = (filtro ?? "pendentes") as Filtro;
      const rows = normalizeRows(
        (await deps.getDelegatedTaskList(user.slackUserId, FILTROS[key])) as unknown[]
      );

      return toolText({
        filtro: key,
        total: rows.length,
        tarefas: await formatTaskRows(rows, deps),
      });
    }
  );

  server.registerTool(
    "fta_ver_tarefa",
    {
      title: "Ver detalhes de uma tarefa",
      description:
        "Mostra os detalhes e o histórico recente de uma tarefa pelo ID. Respeita as mesmas permissões do portal (tarefas privadas só para quem participa).",
      inputSchema: {
        tarefa_id: z.string().min(1).describe("ID da tarefa (aparece nas listas e no link do portal)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ tarefa_id }) => {
      const id = tarefa_id.trim();

      const allowed = await deps.canAccessTask(user.slackUserId, id);

      if (!allowed) {
        return toolError(
          "Tarefa não encontrada ou você não tem acesso a ela."
        );
      }

      const task = await deps.getTaskDetails(id);

      return toolText({
        id: task.id,
        titulo: task.title,
        descricao: task.description,
        responsavel: task.responsible,
        backup: task.backupResponsible,
        delegada_por: task.delegatedBy,
        prazo: formatDateSaoPaulo(task.deadline),
        prazo_original: formatDateSaoPaulo(task.originalDeadline),
        horario: task.deadlineTime,
        urgencia: task.urgency,
        tipo: task.taskType === "on_demand" ? "AOR (sob demanda)" : "normal",
        recorrencia: task.recurrence && task.recurrence !== "none" ? task.recurrence : null,
        privada: task.calendarPrivate,
        copias: task.copies,
        processo_notion: task.notionProcessUrl,
        link: `${deps.baseUrl}/portal/tasks/${task.id}`,
        historico: task.auditLogs.map(log => ({
          acao: log.action,
          quem: log.actorName,
          quando: log.createdAt,
        })),
      });
    }
  );
}

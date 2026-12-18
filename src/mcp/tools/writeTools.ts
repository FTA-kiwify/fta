// src/mcp/tools/writeTools.ts
//
// Ferramentas de ESCRITA do MCP: criar/delegar, concluir, reprogramar e
// cancelar tarefas. Todas funcionam em dois passos:
//   1) sem "confirmar": devolvem um resumo do que vai acontecer;
//   2) com confirmar=true: executam.
// Assim o Claude sempre mostra o resumo e pede o "ok" antes.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpUser } from "./readTools";
import { formatDateSaoPaulo } from "./readTools";
import type { CreateTaskInput } from "../actions/validation";
import { McpActionError, todayIsoSaoPaulo, validateCreateTask } from "../actions/validation";
import { WriteGateError, assertWriteAllowed } from "../writeGate";
import type { CollaboratorOption } from "../actions/collaboratorSearch";

export type WriteToolDeps = {
  baseUrl: string;
  searchCollaborators: (query: string) => Promise<CollaboratorOption[]>;
  resolveNames: (ids: string[]) => Promise<Record<string, string>>;
  getTask: (taskId: string) => Promise<{
    id: string;
    title: string;
    status: string;
    taskType: string;
    term: Date | null;
    deadlineTime: string | null;
    responsible: string;
    delegation: string | null;
    participants: string[];
  } | null>;
  createTask: (input: CreateTaskInput) => Promise<{ taskId: string; title: string }>;
  completeTask: (args: { actorSlackId: string; taskId: string }) => Promise<{ completed: string[]; nextCreated: string[] }>;
  rescheduleTask: (args: { actorSlackId: string; taskId: string; newDateIso: string; newTime?: string | null }) => Promise<unknown>;
  cancelTask: (args: { actorSlackId: string; taskId: string }) => Promise<unknown>;
  openThread?: (args: { actorSlackId: string; taskId: string; message?: string | null }) => Promise<{ link: string | null }>;
  audit: (action: string, metadata: unknown) => Promise<void>;
  /** Já é responsável ou já delegou alguma tarefa (modo "users"). */
  isFtaUser?: (slackId: string) => Promise<boolean>;
};

const URGENCIAS = ["light", "asap", "turbo"] as const;
const RECORRENCIAS = [
  "daily",
  "weekly",
  "biweekly",
  "monthly",
  "quarterly",
  "semiannual",
  "annual",
] as const;

const confirmarSchema = z
  .boolean()
  .optional()
  .describe(
    "Deixe vazio na primeira chamada para receber o resumo. Só envie true depois que o usuário confirmar o resumo."
  );

const slackIdSchema = z
  .string()
  .regex(/^[UW][A-Z0-9]{5,}$/, "Use o ID do Slack (ex.: U0123ABCD). Busque com fta_buscar_colaborador.");

function text(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function fail(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof WriteGateError || err instanceof McpActionError) {
      return fail(err.message);
    }

    throw err;
  }
}

function preview(acao: string, resumo: Record<string, unknown>) {
  return text({
    status: "AGUARDANDO_CONFIRMACAO",
    acao,
    resumo,
    instrucao:
      "Mostre este resumo ao usuário e pergunte se pode executar. " +
      "Só chame esta ferramenta de novo com confirmar=true depois de um 'sim' explícito.",
  });
}

export function registerWriteTools(server: McpServer, user: McpUser, deps: WriteToolDeps) {
  server.registerTool(
    "fta_buscar_colaborador",
    {
      title: "Buscar colaborador",
      description:
        "Procura pessoas do Slack da Kiwify pelo nome ou e-mail e devolve o ID do Slack, " +
        "usado para delegar tarefas, definir backup ou cópias.",
      inputSchema: {
        nome: z.string().min(2).describe("Nome, sobrenome ou e-mail da pessoa"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nome }) => {
      const results = await deps.searchCollaborators(nome);

      if (!results.length) {
        return text(`Nenhum colaborador encontrado para "${nome}".`);
      }

      return text({ encontrados: results });
    }
  );

  server.registerTool(
    "fta_criar_tarefa",
    {
      title: "Criar ou delegar tarefa",
      description:
        "Cria uma tarefa no FTA. Quem pede vira 'quem delegou'. Para delegar, informe o ID do " +
        "Slack do responsável (use fta_buscar_colaborador). Notifica no Slack e cria o evento " +
        "no Google Calendar como o portal faz. Primeiro chame sem 'confirmar' para obter o resumo.",
      inputSchema: {
        titulo: z.string().min(1).max(200),
        descricao: z.string().max(4000).optional(),
        responsavel_id: slackIdSchema.describe("ID do Slack do responsável (o próprio usuário se for para ele mesmo)"),
        prazo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("AAAA-MM-DD (obrigatório para tarefa normal)"),
        horario: z.string().regex(/^\d{2}:\d{2}$/).optional().describe("HH:MM, opcional"),
        urgencia: z.enum(URGENCIAS).default("light"),
        tipo: z.enum(["normal", "aor"]).default("normal").describe("aor = AOR/sob demanda, sem prazo"),
        recorrencia: z.enum(RECORRENCIAS).optional(),
        backup_id: slackIdSchema.optional(),
        copias_ids: z.array(slackIdSchema).max(20).optional(),
        privada: z.boolean().optional().describe("Tarefa privada: só participantes veem os detalhes"),
        confirmar: confirmarSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async args =>
      guarded(async () => {
        const input: CreateTaskInput = {
          actorSlackId: user.slackUserId,
          title: args.titulo,
          description: args.descricao ?? null,
          responsible: args.responsavel_id,
          backupResponsible: args.backup_id ?? null,
          carbonCopies: args.copias_ids ?? [],
          taskType: args.tipo === "aor" ? "on_demand" : "normal",
          term: args.tipo === "aor" ? null : args.prazo ?? null,
          deadlineTime: args.tipo === "aor" ? null : args.horario ?? null,
          recurrence: args.tipo === "aor" ? null : args.recorrencia ?? null,
          urgency: args.urgencia ?? "light",
          calendarPrivate: args.privada ?? false,
        };

        validateCreateTask(input);

        const people = [
          user.slackUserId,
          input.responsible,
          input.backupResponsible,
          ...(input.carbonCopies ?? []),
        ];

        await assertWriteAllowed(people, { requester: user.slackUserId, isFtaUser: deps.isFtaUser });

        if (!args.confirmar) {
          const names = await deps.resolveNames(people.filter(Boolean) as string[]);

          return preview("criar_tarefa", {
            titulo: input.title,
            descricao: input.description,
            responsavel: names[input.responsible] ?? input.responsible,
            delegada_por: names[user.slackUserId] ?? user.name,
            backup: input.backupResponsible ? names[input.backupResponsible] ?? input.backupResponsible : null,
            copias: (input.carbonCopies ?? []).map(id => names[id] ?? id),
            tipo: input.taskType === "on_demand" ? "AOR (sob demanda)" : "normal",
            prazo: input.term,
            horario: input.deadlineTime,
            urgencia: input.urgency,
            recorrencia: input.recurrence,
            privada: input.calendarPrivate,
            efeitos: "Notifica o responsável no Slack e cria o evento no Google Calendar.",
          });
        }

        const created = await deps.createTask(input);

        await deps.audit("MCP_TASK_CREATED", { taskId: created.taskId, responsible: input.responsible });

        return text({
          status: "CRIADA",
          id: created.taskId,
          titulo: created.title,
          link: `${deps.baseUrl}/portal/tasks/${created.taskId}`,
        });
      })
  );

  // Ações sobre tarefas que já existem: mesma estrutura.
  const existingTaskTool = (config: {
    name: string;
    title: string;
    description: string;
    destructive: boolean;
    extraSchema?: Record<string, z.ZodTypeAny>;
    check: (task: NonNullable<Awaited<ReturnType<WriteToolDeps["getTask"]>>>, args: any) => void;
    summary: (task: NonNullable<Awaited<ReturnType<WriteToolDeps["getTask"]>>>, args: any) => Record<string, unknown>;
    run: (taskId: string, args: any) => Promise<unknown>;
    auditAction: string;
    doneStatus: string;
  }) => {
    server.registerTool(
      config.name,
      {
        title: config.title,
        description: `${config.description} Primeiro chame sem 'confirmar' para obter o resumo.`,
        inputSchema: {
          tarefa_id: z.string().min(1),
          ...(config.extraSchema ?? {}),
          confirmar: confirmarSchema,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: config.destructive,
          idempotentHint: false,
        },
      },
      async (args: any) =>
        guarded(async () => {
          const taskId = String(args.tarefa_id).trim();
          const task = await deps.getTask(taskId);

          if (!task) {
            return fail("Tarefa não encontrada.");
          }

          if (
            task.responsible !== user.slackUserId &&
            task.delegation !== user.slackUserId
          ) {
            return fail("Apenas o responsável ou quem delegou a tarefa pode fazer isso.");
          }

          await assertWriteAllowed([user.slackUserId, ...task.participants], { requester: user.slackUserId, isFtaUser: deps.isFtaUser });

          config.check(task, args);

          if (!args.confirmar) {
            return preview(config.name.replace(/^fta_/, ""), {
              tarefa: task.title,
              prazo_atual: formatDateSaoPaulo(task.term),
              ...config.summary(task, args),
              link: `${deps.baseUrl}/portal/tasks/${task.id}`,
            });
          }

          const result = await config.run(task.id, args);

          await deps.audit(config.auditAction, { taskId: task.id });

          return text({
            status: config.doneStatus,
            tarefa: task.title,
            detalhes: result,
            link: `${deps.baseUrl}/portal/tasks/${task.id}`,
          });
        })
    );
  };

  const assertOpen = (task: { status: string }) => {
    if (task.status === "done" || task.status === "cancelled") {
      throw new McpActionError("Esta tarefa já está fechada (concluída ou cancelada).");
    }
  };

  existingTaskTool({
    name: "fta_concluir_tarefa",
    title: "Concluir tarefa",
    description:
      "Conclui uma tarefa (responsável ou quem delegou). Se for recorrente, o FTA cria a próxima.",
    destructive: false,
    check: task => {
      assertOpen(task);

      if (task.taskType === "on_demand") {
        throw new McpActionError("Tarefas AOR não podem ser concluídas.");
      }
    },
    summary: () => ({ efeitos: "Marca como concluída e avisa os envolvidos no Slack." }),
    run: taskId => deps.completeTask({ actorSlackId: user.slackUserId, taskId }),
    auditAction: "MCP_TASK_COMPLETED",
    doneStatus: "CONCLUIDA",
  });

  existingTaskTool({
    name: "fta_reprogramar_tarefa",
    title: "Reprogramar tarefa",
    description: "Muda o prazo de uma tarefa (responsável ou quem delegou).",
    destructive: false,
    extraSchema: {
      nova_data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("AAAA-MM-DD"),
      horario: z.string().regex(/^\d{2}:\d{2}$/).optional().describe("HH:MM, opcional"),
    },
    check: (task, args) => {
      assertOpen(task);

      if (task.taskType === "on_demand") {
        throw new McpActionError("Tarefas AOR não possuem prazo para reprogramar.");
      }

      if (String(args.nova_data) < todayIsoSaoPaulo()) {
        throw new McpActionError("Não é permitido reprogramar para uma data passada.");
      }
    },
    summary: (_task, args) => ({
      novo_prazo: args.nova_data,
      novo_horario: args.horario ?? null,
      efeitos: "Atualiza o Google Calendar e avisa os envolvidos no Slack.",
    }),
    run: (taskId, args) =>
      deps.rescheduleTask({
        actorSlackId: user.slackUserId,
        taskId,
        newDateIso: args.nova_data,
        newTime: args.horario ?? null,
      }),
    auditAction: "MCP_TASK_RESCHEDULED",
    doneStatus: "REPROGRAMADA",
  });

  existingTaskTool({
    name: "fta_cancelar_tarefa",
    title: "Cancelar tarefa",
    description: "Cancela uma tarefa. Só quem delegou pode cancelar.",
    destructive: true,
    check: task => {
      assertOpen(task);

      if (task.delegation !== user.slackUserId) {
        throw new McpActionError("Só quem delegou a tarefa pode cancelá-la.");
      }
    },
    summary: () => ({
      efeitos: "Cancela a tarefa, remove o evento do Google Calendar e avisa os envolvidos no Slack.",
    }),
    run: taskId => deps.cancelTask({ actorSlackId: user.slackUserId, taskId }),
    auditAction: "MCP_TASK_CANCELLED",
    doneStatus: "CANCELADA",
  });

  server.registerTool(
    "fta_abrir_thread",
    {
      title: "Abrir thread da tarefa",
      description:
        "Abre uma thread no Slack com o FTA e todos os envolvidos na tarefa (igual ao botão 'Abrir thread'), " +
        "marcando as pessoas. Opcionalmente já envia uma mensagem sua na thread, por exemplo pedindo algo a alguém. " +
        "Responsável, quem delegou ou quem está em cópia podem abrir. Primeiro chame sem 'confirmar' para obter o resumo.",
      inputSchema: {
        tarefa_id: z.string().min(1),
        mensagem: z.string().max(3000).optional().describe("Texto que você quer mandar na thread (opcional)"),
        confirmar: confirmarSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args: any) =>
      guarded(async () => {
        if (!deps.openThread) return fail("Abrir thread não está disponível.");
        const taskId = String(args.tarefa_id).trim();
        const task = await deps.getTask(taskId);
        if (!task) return fail("Tarefa não encontrada.");

        if (!task.participants.includes(user.slackUserId)) {
          return fail("Só quem está envolvido na tarefa (responsável, quem delegou, backup ou cópia) pode abrir a thread.");
        }

        await assertWriteAllowed([user.slackUserId, ...task.participants], { requester: user.slackUserId, isFtaUser: deps.isFtaUser });

        const people = Array.from(new Set([user.slackUserId, ...task.participants]));

        if (!args.confirmar) {
          const names = await deps.resolveNames(people);
          return preview("abrir_thread", {
            tarefa: task.title,
            envolvidos: people.map(id => names[id] ?? id),
            mensagem: args.mensagem ?? null,
            efeitos: "Abre um grupo no Slack com o FTA e os envolvidos, cria a thread da tarefa marcando todos" +
              (args.mensagem ? " e manda a sua mensagem nela." : "."),
            link: `${deps.baseUrl}/portal/tasks/${task.id}`,
          });
        }

        const result = await deps.openThread({ actorSlackId: user.slackUserId, taskId: task.id, message: args.mensagem ?? null });
        await deps.audit("MCP_TASK_THREAD_OPENED", { taskId: task.id });

        return text({
          status: "THREAD_ABERTA",
          tarefa: task.title,
          thread: result.link,
          link: `${deps.baseUrl}/portal/tasks/${task.id}`,
        });
      })
  );
}

// src/mcp/actions/validation.ts
// Regras de validação das ações do MCP (sem dependências pesadas).

export class McpActionError extends Error {}

export function todayIsoSaoPaulo() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export type CreateTaskInput = {
  actorSlackId: string;
  title: string;
  description?: string | null;
  responsible: string;
  backupResponsible?: string | null;
  carbonCopies?: string[];
  taskType: "normal" | "on_demand";
  term?: string | null; // AAAA-MM-DD
  deadlineTime?: string | null; // HH:MM
  recurrence?: string | null;
  urgency: "light" | "asap" | "turbo";
  calendarPrivate?: boolean;
};

export function validateCreateTask(input: CreateTaskInput) {
  if (!input.title.trim()) {
    throw new McpActionError("Informe o título da tarefa.");
  }

  if (!input.responsible.trim()) {
    throw new McpActionError("Informe o responsável.");
  }

  if (input.backupResponsible && input.backupResponsible === input.responsible) {
    throw new McpActionError("O backup deve ser diferente do responsável.");
  }

  if (input.taskType === "normal" && !input.term) {
    throw new McpActionError("Informe o prazo (AAAA-MM-DD) da tarefa.");
  }

  if (input.term && !/^\d{4}-\d{2}-\d{2}$/.test(input.term)) {
    throw new McpActionError("Prazo deve estar no formato AAAA-MM-DD.");
  }

  if (input.term && input.term < todayIsoSaoPaulo()) {
    throw new McpActionError("Não é permitido criar atividade com data passada.");
  }

  if (input.deadlineTime && !/^\d{2}:\d{2}$/.test(input.deadlineTime)) {
    throw new McpActionError("Horário deve estar no formato HH:MM.");
  }
}


// src/mcp/slackBot/commandHandler.ts
//
// @FTA sem IA: entende comandos curtos (commandParser), mostra um resumo
// com botões Confirmar/Cancelar e, no clique, executa usando as mesmas
// ferramentas do MCP (mesmas regras, travas, notificações e auditoria).

import type { WebClient } from "@slack/web-api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { prisma } from "../../lib/prisma";
import { validateCollaborator } from "../auth/validateCollaborator";
import { nowSeconds, signMcpToken, verifyMcpToken } from "../auth/tokens";
import { getPublicBaseUrl } from "../config";
import { registerAllTools } from "../mcpRoutes";
import { HELP_TEXT, parseCommand, type ParsedCommand } from "./commandParser";

type Logger = { error: (obj: unknown, msg?: string) => void };

export const FTA_CMD_CONFIRM_ACTION_ID = "fta_cmd_confirm";
export const FTA_CMD_CANCEL_ACTION_ID = "fta_cmd_cancel";

const PENDING_TTL_SECONDS = 30 * 60;

type User = { slackUserId: string; name: string; email: string | null };

async function withTools<T>(
  slack: WebClient,
  user: User,
  log: Logger,
  fn: (call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>) => Promise<T>
) {
  const server = new McpServer({ name: "fta-slack-cmd", version: "1.0.0" });

  registerAllTools(server, user, {
    slack,
    baseUrl: getPublicBaseUrl(),
    log,
    auditPath: "/slack/mention",
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fta-slack-cmd", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);

  try {
    return await fn(async (name, args) => {
      const res: any = await client.callTool({ name, arguments: args });
      const text = (res.content ?? [])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("\n");
      return { text, isError: !!res.isError };
    });
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

function todayIso() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function br(iso: string | null | undefined) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

const URG: Record<string, string> = { light: "🟢 Light", asap: "🟡 ASAP", turbo: "🔴 Turbo" };
const REC: Record<string, string> = {
  daily: "Diária",
  weekly: "Semanal",
  biweekly: "Quinzenal",
  monthly: "Mensal",
  quarterly: "Trimestral",
  semiannual: "Semestral",
  annual: "Anual",
};

function summaryLines(tool: string, preview: any): string[] {
  const r = preview?.resumo ?? {};

  if (tool === "fta_criar_tarefa") {
    return [
      `*Criar tarefa:* ${r.titulo}`,
      `• *Responsável:* ${r.responsavel}${r.backup ? `  • *Backup:* ${r.backup}` : ""}`,
      r.tipo === "normal"
        ? `• *Prazo:* ${br(r.prazo)}${r.horario ? ` às ${r.horario}` : ""}  • *Urgência:* ${URG[r.urgencia] ?? r.urgencia}`
        : "• *Tipo:* AOR (sob demanda, sem prazo)",
      ...(r.recorrencia ? [`• *Recorrência:* ${REC[r.recorrencia] ?? r.recorrencia}`] : []),
      ...(r.copias?.length ? [`• *Cópias:* ${r.copias.join(", ")}`] : []),
      ...(r.privada ? ["• 🔒 Privada"] : []),
    ];
  }

  const action: Record<string, string> = {
    fta_concluir_tarefa: "Concluir",
    fta_cancelar_tarefa: "Cancelar",
    fta_reprogramar_tarefa: "Reprogramar",
  };

  return [
    `*${action[tool] ?? tool}:* ${r.tarefa}`,
    ...(r.novo_prazo ? [`• *Novo prazo:* ${br(r.novo_prazo)}${r.novo_horario ? ` às ${r.novo_horario}` : ""}  (antes: ${br(r.prazo_atual)})`] : []),
  ];
}

function confirmBlocks(lines: string[], token: string) {
  return [
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Confirmar" },
          action_id: FTA_CMD_CONFIRM_ACTION_ID,
          value: token,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Cancelar" },
          action_id: FTA_CMD_CANCEL_ACTION_ID,
          value: token,
        },
      ],
    },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: "Só quem pediu pode confirmar. O pedido expira em 30 minutos." }],
    },
  ];
}

// Acha a tarefa ligada à thread: a mensagem aberta do FTA, ou uma tarefa
// criada pelo @FTA a partir desta thread (o link da thread vai na descrição).
async function findTaskForThread(slack: WebClient, channel: string, threadTs: string) {
  const byOpenMessage = await prisma.task.findFirst({
    where: { slackOpenChannelId: channel, slackOpenMessageTs: threadTs },
    select: { id: true },
  });

  if (byOpenMessage) return byOpenMessage.id;

  const marker = `fta-thread:${channel}:${threadTs}`;

  const byDescription = await prisma.task.findFirst({
    where: { description: { contains: marker }, status: { notIn: ["done", "cancelled"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });

  void slack;
  return byDescription?.id ?? null;
}

export async function handleCommandMention(args: {
  slack: WebClient;
  channel: string;
  threadTs: string;
  text: string;
  user: User;
  botUserId: string | null;
  threadRootText: string;
  threadPermalink: string | null;
  log: Logger;
  reply: (text: string, blocks?: unknown[]) => Promise<unknown>;
}) {
  const { slack, channel, threadTs, user, log, reply } = args;
  const today = todayIso();
  const cmd: ParsedCommand = parseCommand(args.text, {
    botUserId: args.botUserId,
    authorId: user.slackUserId,
    todayIso: today,
  });

  if (cmd.kind === "help") {
    await reply(HELP_TEXT);
    return;
  }

  let tool: string;
  let toolArgs: Record<string, unknown>;

  if (cmd.kind === "create") {
    if (!cmd.responsible) {
      await reply(
        "Para quem é a tarefa? Mencione a pessoa, por exemplo: `@FTA criar @Michele revisar extrato até segunda` (ou `pra mim`)."
      );
      return;
    }

    if (!cmd.aor && !cmd.term) {
      await reply("Qual o prazo? Exemplo: `até amanhã`, `até segunda`, `até 21/12` ou `dia 21`.");
      return;
    }

    const rootExcerpt = args.threadRootText.replace(/\s+/g, " ").trim().slice(0, 280);
    const title = (cmd.title || rootExcerpt || "Tarefa criada pelo Slack").slice(0, 200);

    const descriptionParts = [
      rootExcerpt && rootExcerpt !== title ? `Contexto da thread: "${rootExcerpt}"` : null,
      args.threadPermalink ? `Thread: ${args.threadPermalink}` : null,
      `fta-thread:${channel}:${threadTs}`,
    ].filter(Boolean);

    tool = "fta_criar_tarefa";
    toolArgs = {
      titulo: title,
      descricao: descriptionParts.join("\n"),
      responsavel_id: cmd.responsible,
      tipo: cmd.aor ? "aor" : "normal",
      urgencia: cmd.urgency,
      ...(cmd.term ? { prazo: cmd.term } : {}),
      ...(cmd.time ? { horario: cmd.time } : {}),
      ...(cmd.recurrence ? { recorrencia: cmd.recurrence } : {}),
      ...(cmd.backup ? { backup_id: cmd.backup } : {}),
      ...(cmd.copies.length ? { copias_ids: cmd.copies } : {}),
      ...(cmd.private ? { privada: true } : {}),
    };
  } else {
    const taskId = cmd.taskId ?? (await findTaskForThread(slack, channel, threadTs));

    if (!taskId) {
      await reply(
        "Não achei a tarefa desta thread. Use o comando dentro da thread da tarefa ou informe o ID da tarefa."
      );
      return;
    }

    if (cmd.kind === "reschedule") {
      if (!cmd.term) {
        await reply("Para quando? Exemplo: `@FTA reprogramar para sexta 10h` ou `para 22/12`.");
        return;
      }

      tool = "fta_reprogramar_tarefa";
      toolArgs = { tarefa_id: taskId, nova_data: cmd.term, ...(cmd.time ? { horario: cmd.time } : {}) };
    } else {
      tool = cmd.kind === "complete" ? "fta_concluir_tarefa" : "fta_cancelar_tarefa";
      toolArgs = { tarefa_id: taskId };
    }
  }

  // Gera o resumo pelas próprias ferramentas (valida permissões, trava e datas).
  const preview = await withTools(slack, user, log, call => call(tool, toolArgs));

  if (preview.isError) {
    await reply(`Não consegui: ${preview.text}`);
    return;
  }

  let parsed: any = null;

  try {
    parsed = JSON.parse(preview.text);
  } catch {
    // ignore
  }

  if (parsed?.status !== "AGUARDANDO_CONFIRMACAO") {
    await reply(`Não consegui montar o resumo: ${preview.text}`);
    return;
  }

  const token = signMcpToken({
    t: "cmd",
    sub: user.slackUserId,
    tool,
    args: toolArgs,
    exp: nowSeconds() + PENDING_TTL_SECONDS,
  });

  if (token.length > 2000) {
    await reply("O pedido ficou grande demais. Tente um título ou descrição menor.");
    return;
  }

  const lines = summaryLines(tool, parsed);
  await reply(lines.join("\n"), confirmBlocks(lines, token));
}

// Clique nos botões do resumo (vem de /slack/interactive).
export async function handleCommandButton(args: {
  slack: WebClient;
  payload: any;
  log: Logger;
}) {
  const { slack, payload, log } = args;
  const action = payload.actions?.[0];
  const clicker = String(payload.user?.id ?? "");
  const responseUrl = String(payload.response_url ?? "");

  const respond = async (text: string, replace = true) => {
    if (!responseUrl) return;
    await fetch(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        replace
          ? { replace_original: true, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] }
          : { response_type: "ephemeral", replace_original: false, text }
      ),
    }).catch(err => log.error({ err }, "[FTA_CMD] response_url failed"));
  };

  const pending = verifyMcpToken(action?.value, "cmd");

  if (!pending) {
    await respond("⌛ Este pedido expirou. Mencione o FTA de novo para refazer.");
    return;
  }

  if (pending.sub !== clicker) {
    await respond("Só quem fez o pedido pode confirmar ou cancelar.", false);
    return;
  }

  if (action.action_id === FTA_CMD_CANCEL_ACTION_ID) {
    await respond("❌ Pedido cancelado. Nada foi alterado.");
    return;
  }

  let collaborator;

  try {
    collaborator = await validateCollaborator(slack, clicker);
  } catch (err) {
    await respond(`Não foi possível executar: ${err instanceof Error ? err.message : "sem acesso ao FTA."}`);
    return;
  }

  const result = await withTools(
    slack,
    { slackUserId: collaborator.slackUserId, name: collaborator.name, email: collaborator.email },
    log,
    call => call(pending.tool, { ...pending.args, confirmar: true })
  );

  if (result.isError) {
    await respond(`⚠️ Não foi possível executar: ${result.text}`);
    return;
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    // ignore
  }

  const label: Record<string, string> = {
    CRIADA: "✅ Tarefa criada",
    CONCLUIDA: "✅ Tarefa concluída",
    REPROGRAMADA: "📅 Tarefa reprogramada",
    CANCELADA: "🚫 Tarefa cancelada",
  };

  const title = parsed?.titulo ?? parsed?.tarefa ?? "";
  const link = parsed?.link ? ` • <${parsed.link}|abrir no portal>` : "";

  await respond(`${label[parsed?.status] ?? "✅ Feito"}: *${title}* (por <@${clicker}>)${link}`);
}

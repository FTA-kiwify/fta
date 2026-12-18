// src/mcp/mcpRoutes.ts
//
// Ponto de entrada do MCP do FTA: POST /mcp
// Tudo aqui é novo e isolado: não altera nenhuma rota do Slack ou do portal.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebClient } from "@slack/web-api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { prisma } from "../lib/prisma";
import { logPortalAction } from "../services/portal/portalAuditService";
import { validateCollaborator } from "./auth/validateCollaborator";
import { verifyMcpToken } from "./auth/tokens";
import { getPublicBaseUrl } from "./config";
import { mcpOAuthRoutes, type McpOAuthDeps } from "./oauthRoutes";
import { defaultReadToolDeps, registerReadTools, type McpUser } from "./tools/readTools";
import { registerWriteTools } from "./tools/writeTools";
import { getWriteMode } from "./writeGate";
import { resolveManySlackNames } from "../services/slackUserLookup";
import { searchCollaborators } from "./actions/collaboratorSearch";
// As ações de escrita carregam services do Slack/Calendar; são importadas
// só quando usadas.
const loadActions = () => import("./actions/taskActions");

export type McpRouteDeps = McpOAuthDeps & {
  // Confere rapidamente (só banco) se a pessoa não foi desativada no FTA.
  isCollaboratorBlocked: (slackUserId: string) => Promise<boolean>;
  registerTools: (server: McpServer, user: McpUser, request: FastifyRequest) => void;
};

type Logger = { error: (obj: unknown, msg?: string) => void };

// Registra as ferramentas do FTA num servidor MCP. Usado pelo conector
// (/mcp) e pelo @FTA no Slack, para os dois terem exatamente as mesmas regras.
export function registerAllTools(
  server: McpServer,
  user: McpUser,
  ctx: { slack: WebClient; baseUrl: string; log: Logger; auditPath: string }
) {
  const { slack, baseUrl, log } = ctx;

  registerReadTools(server, user, defaultReadToolDeps(baseUrl));

  // Escrita só aparece se MCP_WRITE_MODE estiver configurado (ver writeGate.ts).
  if (getWriteMode() === "off") {
    return;
  }

  registerWriteTools(server, user, {
    baseUrl,
    searchCollaborators: query => searchCollaborators(slack, query),
    resolveNames: resolveManySlackNames,
    isFtaUser: async slackId => {
      const found = await prisma.task.findFirst({
        where: { OR: [{ responsible: slackId }, { delegation: slackId }] },
        select: { id: true },
      });
      return !!found;
    },
    getTask: async taskId => {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: {
          id: true,
          title: true,
          status: true,
          taskType: true,
          term: true,
          deadlineTime: true,
          responsible: true,
          delegation: true,
          backupResponsible: true,
          carbonCopies: { select: { slackUserId: true } },
        },
      });

      if (!task) {
        return null;
      }

      return {
        ...task,
        participants: [
          task.responsible,
          task.delegation,
          task.backupResponsible,
          ...task.carbonCopies.map(c => c.slackUserId),
        ].filter(Boolean) as string[],
      };
    },
    createTask: async input => (await loadActions()).createTaskAction(slack, input, log),
    completeTask: async args => (await loadActions()).completeTaskAction(slack, args),
    rescheduleTask: async args => (await loadActions()).rescheduleTaskAction(slack, args, log),
    cancelTask: async args => (await loadActions()).cancelTaskAction(slack, args),
    openThread: async args => (await loadActions()).openThreadAction(slack, args),
    audit: async (action, metadata) => {
      try {
        await logPortalAction({
          slackUserId: user.slackUserId,
          userName: user.name,
          userEmail: user.email,
          action,
          entityType: "task",
          entityId: (metadata as any)?.taskId ?? null,
          path: ctx.auditPath,
          metadata,
        });
      } catch {
        // auditoria nunca derruba a ação
      }
    },
  });
}

export function defaultMcpRouteDeps(): McpRouteDeps {
  const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

  return {
    validateCollaborator: slackUserId => validateCollaborator(slack, slackUserId),

    audit: async args => {
      await logPortalAction({
        slackUserId: args.slackUserId,
        userName: args.userName,
        userEmail: args.userEmail,
        action: args.action,
        entityType: "mcp",
        path: "/mcp",
        metadata: args.metadata,
      });
    },

    isCollaboratorBlocked: async slackUserId => {
      const state = await prisma.collaboratorState.findUnique({
        where: { slackUserId },
        select: { status: true },
      });

      return state?.status === "inactive";
    },

    registerTools: (server, user, request) =>
      registerAllTools(server, user, {
        slack,
        baseUrl: getPublicBaseUrl(request),
        log: request.log,
        auditPath: "/mcp",
      }),
  };
}

function unauthorized(request: FastifyRequest, reply: FastifyReply, description: string) {
  const metadataUrl = `${getPublicBaseUrl(request)}/.well-known/oauth-protected-resource/mcp`;

  return reply
    .code(401)
    .header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${metadataUrl}", error="invalid_token", error_description="${description}"`
    )
    .send({
      jsonrpc: "2.0",
      error: { code: -32001, message: description },
      id: null,
    });
}

export async function mcpRoutes(app: FastifyInstance, deps: McpRouteDeps = defaultMcpRouteDeps()) {
  await mcpOAuthRoutes(app, deps);

  app.post("/mcp", async (request, reply) => {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

    const access = verifyMcpToken(token, "access");

    if (!access) {
      return unauthorized(request, reply, "Token ausente ou expirado.");
    }

    if (await deps.isCollaboratorBlocked(access.sub)) {
      return unauthorized(request, reply, "Colaborador sem acesso ao FTA.");
    }

    const user: McpUser = {
      slackUserId: access.sub,
      name: access.name,
      email: access.email,
    };

    // Modo sem sessão: um servidor novo por requisição.
    const server = new McpServer(
      { name: "fta-kiwify", version: "1.0.0" },
      {
        instructions:
          "FTA é a ferramenta de tarefas da Kiwify (Slack + portal). " +
          "Use as ferramentas fta_* para consultar e gerenciar as tarefas do usuário autenticado. " +
          "Para criar, concluir, reprogramar ou cancelar: chame primeiro sem confirmar, mostre o resumo e só confirme após um sim explícito do usuário. " +
          "Datas estão no fuso de São Paulo (AAAA-MM-DD). Sempre mostre o link do portal ao citar uma tarefa.",
      }
    );

    deps.registerTools(server, user, request);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    reply.hijack();

    reply.raw.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (err) {
      request.log.error({ err }, "MCP request failed");

      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "Content-Type": "application/json" });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Erro interno do FTA." },
            id: null,
          })
        );
      }
    }
  });

  // Sem sessão: não há stream GET nem encerramento de sessão.
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header("Allow", "POST")
      .send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Método não permitido." },
        id: null,
      });

  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
}

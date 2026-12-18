// src/mcp/slackBot/mentionHandler.ts
//
// Quando alguém menciona o FTA (@FTA) numa thread ou canal, lemos a thread,
// conferimos quem é a pessoa e respondemos na própria thread usando as
// ferramentas do MCP em nome dela.

import type { WebClient } from "@slack/web-api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { validateCollaborator } from "../auth/validateCollaborator";
import { getPublicBaseUrl } from "../config";
import { registerAllTools } from "../mcpRoutes";
import { resolveManySlackNames } from "../../services/slackUserLookup";
import { anthropicCaller } from "./anthropic";
import { buildSystemPrompt, runMentionAgent, type ThreadMessage, type ToolCaller } from "./agent";
import { handleCommandMention } from "./commandHandler";
import { stripAppSignature } from "./messageText";

type Logger = { error: (obj: unknown, msg?: string) => void };

let cachedBotUserId: string | null = null;

async function getBotUserId(slack: WebClient) {
  if (cachedBotUserId) return cachedBotUserId;
  const auth: any = await slack.auth.test();
  cachedBotUserId = auth.user_id ?? null;
  return cachedBotUserId;
}

const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

function todayParts() {
  const now = new Date();
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const weekday = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    weekday: "long",
  }).format(now);
  return { iso, weekday };
}

async function inProcessTools(
  slack: WebClient,
  user: { slackUserId: string; name: string; email: string | null },
  log: Logger
): Promise<ToolCaller & { close: () => Promise<void> }> {
  const server = new McpServer({ name: "fta-slack-bot", version: "1.0.0" });

  registerAllTools(server, user, {
    slack,
    baseUrl: getPublicBaseUrl(),
    log,
    auditPath: "/slack/mention",
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fta-slack-bot", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);

  return {
    listTools: async () => {
      const { tools } = await client.listTools();
      return tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Record<string, unknown>,
      }));
    },
    callTool: async (name, args) => {
      const res: any = await client.callTool({ name, arguments: args });
      const text = (res.content ?? [])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("\n");
      return { text, isError: !!res.isError };
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

export async function handleAppMention(args: {
  slack: WebClient;
  event: any;
  log: Logger;
}) {
  const { slack, event, log } = args;

  const channel = String(event.channel ?? "");
  const userId = String(event.user ?? "");
  const eventTs = String(event.ts ?? "");
  const threadTs = String(event.thread_ts ?? event.ts ?? "");

  if (!channel || !userId || !eventTs || event.bot_id) {
    return;
  }

  const reply = (text: string, blocks?: unknown[]) =>
    slack.chat
      .postMessage({ channel, thread_ts: threadTs, text, ...(blocks ? { blocks: blocks as any } : {}) })
      .catch(err => log.error({ err }, "[FTA_BOT] postMessage failed"));

  try {
    // 1) Lê a thread direto do Slack. Isso também confirma que a mensagem
    //    existe de verdade e foi escrita por essa pessoa (evita eventos falsos).
    const replies: any = await slack.conversations.replies({
      channel,
      ts: threadTs,
      limit: 50,
    });

    const messages: any[] = replies.messages ?? [];
    const original = messages.find(m => m.ts === eventTs);

    if (!original || original.user !== userId) {
      log.error({ channel, eventTs }, "[FTA_BOT] menção não confirmada no Slack; ignorada");
      return;
    }

    // 2) Quem pediu pode usar o FTA?
    let collaborator;

    try {
      collaborator = await validateCollaborator(slack, userId);
    } catch (err) {
      await reply(`Não consigo atender esse pedido: ${err instanceof Error ? err.message : "sem acesso ao FTA."}`);
      return;
    }

    const botUserId = await getBotUserId(slack);
    const callModel = anthropicCaller();

    // Sem chave da API de IA: modo de comandos (custo zero).
    if (!callModel) {
      const root = messages.find(m => m.ts === threadTs);
      const permalink: any = await slack.chat
        .getPermalink({ channel, message_ts: threadTs })
        .catch(() => null);

      await handleCommandMention({
        slack,
        channel,
        threadTs,
        text: stripAppSignature(String(original.text ?? "")),
        user: { slackUserId: collaborator.slackUserId, name: collaborator.name, email: collaborator.email },
        botUserId,
        threadRootText:
          root && root.ts !== eventTs
            ? stripAppSignature(String(root.text ?? "")).replace(MENTION_RE, "").trim()
            : "",
        threadPermalink: permalink?.permalink ?? null,
        log,
        reply,
      });
      return;
    }

    // 3) Monta a conversa com nomes no lugar dos IDs.

    const ids = new Set<string>();
    for (const m of messages) {
      if (m.user) ids.add(m.user);
      for (const match of String(m.text ?? "").matchAll(MENTION_RE)) ids.add(match[1]);
    }
    if (botUserId) ids.delete(botUserId);

    const names = await resolveManySlackNames(Array.from(ids));

    const cleanText = (text: string) =>
      text
        .replace(MENTION_RE, (_all, id: string) =>
          id === botUserId ? "@FTA" : `@${names[id] ?? id} (${id})`
        )
        .trim();

    const thread: ThreadMessage[] = messages
      .filter(m => (m.text ?? "").trim())
      .map(m => {
        const isBot = !!m.bot_id || (botUserId ? m.user === botUserId : false);
        return {
          authorId: m.user ?? "",
          authorName: isBot ? "FTA" : names[m.user] ?? m.user ?? "?",
          text: cleanText(String(m.text ?? "")),
          isBot,
        };
      });

    const participants = Array.from(ids).map(id => ({ id, name: names[id] ?? id }));
    const { iso, weekday } = todayParts();

    const tools = await inProcessTools(
      slack,
      { slackUserId: collaborator.slackUserId, name: collaborator.name, email: collaborator.email },
      log
    );

    try {
      const answer = await runMentionAgent({
        callModel,
        tools,
        system: buildSystemPrompt({
          todayIso: iso,
          weekday,
          userName: collaborator.name,
          userId: collaborator.slackUserId,
          participants,
        }),
        thread,
        threadKey: `${channel}:${threadTs}:${userId}`,
        currentEventTs: eventTs,
      });

      await reply(answer);
    } finally {
      await tools.close();
    }
  } catch (err) {
    log.error({ err }, "[FTA_BOT] falha ao responder menção");
    await reply("Tive um problema para processar esse pedido. Tente de novo em instantes.");
  }
}

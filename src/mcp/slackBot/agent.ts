// src/mcp/slackBot/agent.ts
//
// O "cérebro" do @FTA no Slack. Recebe a conversa da thread, conversa com o
// modelo de IA e usa as MESMAS ferramentas do MCP (consulta e escrita),
// com as mesmas permissões e travas.
//
// Regra de segurança: uma ação só é executada (confirmar=true) se o mesmo
// pedido já foi mostrado como resumo nesta thread, para esta pessoa, numa
// mensagem anterior. Assim o modelo nunca confirma sozinho.

import type { AnthropicContent, AnthropicMessage, AnthropicTool, CallModel } from "./anthropic";

export type ToolCaller = {
  listTools: () => Promise<AnthropicTool[]>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
};

export type ThreadMessage = {
  authorName: string;
  authorId: string;
  text: string;
  isBot: boolean;
};

type PendingEntry = {
  key: string;
  createdAt: number;
  eventTs: string;
  tool: string;
  args: Record<string, unknown>;
};

// pendências por thread + pessoa (memória; o Render roda uma instância)
const pending = new Map<string, PendingEntry[]>();
const PENDING_TTL_MS = 30 * 60 * 1000;

function stableArgs(name: string, args: Record<string, unknown>) {
  const { confirmar: _ignored, ...rest } = args;
  const sorted = Object.keys(rest)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = rest[k];
      return acc;
    }, {});
  return `${name}:${JSON.stringify(sorted)}`;
}

function pendingBucket(threadKey: string) {
  const now = Date.now();
  const list = (pending.get(threadKey) ?? []).filter(p => now - p.createdAt < PENDING_TTL_MS);
  pending.set(threadKey, list);
  return list;
}

export function _resetPendingForTests() {
  pending.clear();
}

export function buildSystemPrompt(args: {
  todayIso: string;
  weekday: string;
  userName: string;
  userId: string;
  participants: Array<{ name: string; id: string }>;
}) {
  const people = args.participants.map(p => `- ${p.name} (ID do Slack: ${p.id})`).join("\n");

  return [
    "Você é o FTA, o assistente de tarefas da Kiwify, respondendo dentro de uma thread do Slack.",
    `Hoje é ${args.weekday}, ${args.todayIso} (fuso de São Paulo).`,
    `Quem te chamou: ${args.userName} (ID do Slack: ${args.userId}). Você age em nome dessa pessoa.`,
    "Pessoas que aparecem nesta thread:",
    people || "- (nenhuma além de quem chamou)",
    "",
    "Regras:",
    "1. Use as ferramentas fta_* para consultar e para criar, concluir, reprogramar ou cancelar tarefas.",
    "2. Para descobrir o ID de alguém, use as pessoas da thread acima (apelidos como 'Mi' podem ser a Michele) ou fta_buscar_colaborador. Nunca invente IDs. Se houver dúvida sobre quem é a pessoa, pergunte.",
    "3. Para qualquer ação que altera dados, chame a ferramenta SEM 'confirmar' para gerar o resumo, mostre o resumo e peça para a pessoa responder na thread mencionando o FTA com 'sim' para confirmar.",
    "4. Só chame com confirmar=true quando a mensagem mais recente da pessoa confirmar explicitamente o resumo que você mostrou antes.",
    "5. Use o contexto da thread para preencher título e descrição da tarefa. Se faltar o prazo de uma tarefa normal, pergunte (ou sugira um e peça confirmação).",
    "6. Responda em português, curto, no formato do Slack (*negrito*, listas com •). Inclua o link do portal quando citar uma tarefa.",
  ].join("\n");
}

export async function runMentionAgent(args: {
  callModel: CallModel;
  tools: ToolCaller;
  system: string;
  thread: ThreadMessage[];
  threadKey: string; // canal + thread + pessoa
  currentEventTs: string;
  maxSteps?: number;
}): Promise<string> {
  const toolDefs = await args.tools.listTools();

  // A thread vira uma única mensagem de contexto + o pedido atual.
  const history = args.thread
    .map(m => `${m.isBot ? "FTA (você)" : m.authorName}: ${m.text}`)
    .join("\n");

  const waiting = pendingBucket(args.threadKey);

  const pendingText = waiting.length
    ? "\n\nResumos já mostrados e aguardando confirmação desta pessoa " +
      "(se ela confirmou, chame a mesma ferramenta com EXATAMENTE estes parâmetros e confirmar=true):\n" +
      waiting.map(p => `- ${p.tool} ${JSON.stringify(p.args)}`).join("\n")
    : "";

  const messages: AnthropicMessage[] = [
    {
      role: "user",
      content:
        `Conversa da thread até agora (a última mensagem é o pedido atual):\n\n${history}${pendingText}`,
    },
  ];

  const maxSteps = args.maxSteps ?? 6;

  for (let step = 0; step < maxSteps; step++) {
    const res = await args.callModel({ system: args.system, messages, tools: toolDefs });

    const toolUses = res.content.filter(
      (c): c is Extract<AnthropicContent, { type: "tool_use" }> => c.type === "tool_use"
    );

    if (!toolUses.length) {
      const text = res.content
        .filter((c): c is Extract<AnthropicContent, { type: "text" }> => c.type === "text")
        .map(c => c.text)
        .join("\n")
        .trim();

      return text || "Não consegui entender o pedido. Pode reformular?";
    }

    messages.push({ role: "assistant", content: res.content });

    const results: AnthropicContent[] = [];

    for (const use of toolUses) {
      let input = { ...(use.input ?? {}) };
      const key = stableArgs(use.name, input);
      const bucket = pendingBucket(args.threadKey);

      if (input.confirmar === true) {
        const match = bucket.find(p => p.key === key && p.eventTs !== args.currentEventTs);

        if (!match) {
          // Sem resumo prévio confirmado pela pessoa: vira só resumo.
          delete input.confirmar;
        }
      }

      const out = await args.tools.callTool(use.name, input);

      if (!out.isError && /"AGUARDANDO_CONFIRMACAO"/.test(out.text)) {
        // guarda (substitui) o resumo pendente desta ação
        const others = bucket.filter(p => p.key !== key);
        const { confirmar: _c, ...previewArgs } = input;
        others.push({
          key,
          createdAt: Date.now(),
          eventTs: args.currentEventTs,
          tool: use.name,
          args: previewArgs,
        });
        pending.set(args.threadKey, others);
      }

      if (input.confirmar === true && !out.isError) {
        pending.set(
          args.threadKey,
          pendingBucket(args.threadKey).filter(p => p.key !== key)
        );
      }

      results.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: out.text,
        is_error: out.isError,
      });
    }

    messages.push({ role: "user", content: results });
  }

  return "Precisei de passos demais para esse pedido. Pode dividir em partes menores?";
}

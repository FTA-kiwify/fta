// src/mcp/slackBot/messageText.ts
// Utilitários para transformar o texto bruto do Slack em texto legível.

import type { WebClient } from "@slack/web-api";
import { getSlackUserName } from "../../services/slackUserLookup";
import { parseCommand } from "./commandParser";

export const SLACK_MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;

// Assinatura que o Slack acrescenta quando a mensagem é enviada por um app
// em nome da pessoa (ex.: "O envio foi feito usando @Claude").
export function stripAppSignature(text: string) {
  return text
    .replace(/\s*[*_]*\s*(?:O envio foi feito usando|Sent using)\s*[*_]*\s*(?:<@[UW][A-Z0-9]+(?:\|[^>]*)?>|@\S+)?\s*$/gim, "")
    .trim();
}

export function mentionIds(text: string) {
  return Array.from(new Set(Array.from(text.matchAll(SLACK_MENTION_RE)).map(m => m[1])));
}

export function replaceMentions(
  text: string,
  names: Record<string, string>,
  opts: { dropIds?: string[] } = {}
) {
  return text
    .replace(SLACK_MENTION_RE, (_all, id: string, label?: string) => {
      if (opts.dropIds?.includes(id)) return "";
      const name = names[id] || label || id;
      return `@${name}`;
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

let cachedBotUserId: string | null = null;

export async function getBotUserId(slack: WebClient) {
  if (cachedBotUserId) return cachedBotUserId;
  try {
    const auth: any = await slack.auth.test();
    cachedBotUserId = auth.user_id ?? null;
  } catch {
    cachedBotUserId = null;
  }
  return cachedBotUserId;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T) {
  return Promise.race([p, new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms))]);
}

function todayIso() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shortTitle(text: string) {
  const firstLine = text.split("\n").map(s => s.trim()).find(Boolean) ?? "";
  const firstSentence = firstLine.split(/(?<=[.!?])\s/)[0] ?? firstLine;
  const t = firstSentence.length > 90 ? `${firstSentence.slice(0, 89).trimEnd()}…` : firstSentence;
  return t || "Nova tarefa";
}

// Preenchimento do formulário "Criar tarefa" a partir de uma mensagem.
// O Slack dá só 3 segundos para abrir o formulário, então a busca de
// nomes tem limite de tempo (se demorar, usa o que já tiver).
export async function buildShortcutPrefill(args: {
  slack: WebClient;
  rawText: string;
  authorId: string | null;
  clickerId: string;
  channelId?: string | null;
  threadTs?: string | null;
  resolveName?: (id: string) => Promise<string>;
}) {
  const resolveName = args.resolveName ?? getSlackUserName;
  const botId = await withTimeout(getBotUserId(args.slack), 600, null);
  const raw = stripAppSignature(args.rawText);

  const ids = mentionIds(raw).filter(id => id !== botId);
  if (args.authorId) ids.push(args.authorId);

  const pairs = await withTimeout(
    Promise.all(Array.from(new Set(ids)).map(async id => [id, await resolveName(id)] as const)),
    1200,
    [] as Array<readonly [string, string]>
  );
  const names = Object.fromEntries(pairs);

  const readable = replaceMentions(raw, names, { dropIds: botId ? [botId] : [] });

  // Reaproveita o leitor de comandos para sugerir responsável, prazo e urgência.
  const cmd = parseCommand(raw, { botUserId: botId, authorId: args.clickerId, todayIso: todayIso() });
  const suggested = cmd.kind === "create" ? cmd : null;

  const title = suggested?.title && suggested.responsible ? suggested.title : shortTitle(readable);

  const authorName = args.authorId ? names[args.authorId] ?? null : null;

  return {
    initialTitle: title.slice(0, 150),
    initialDescription: [
      readable.slice(0, 2700),
      authorName ? `\n(Mensagem de ${authorName})` : "",
      // Liga a tarefa à thread: permite "@FTA concluir/reprogramar/cancelar" nela.
      args.channelId && args.threadTs ? `\nfta-thread:${args.channelId}:${args.threadTs}` : "",
    ].join(""),
    ...(suggested?.responsible && suggested.responsible !== botId
      ? { initialResponsible: suggested.responsible }
      : {}),
    ...(suggested?.term ? { initialDueDate: suggested.term } : {}),
    ...(suggested && suggested.urgency !== "light" ? { initialUrgency: suggested.urgency } : {}),
  };
}

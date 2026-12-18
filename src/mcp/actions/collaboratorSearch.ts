// src/mcp/actions/collaboratorSearch.ts
//
// Busca de colaboradores no Slack da Kiwify, para o Claude descobrir
// o ID de quem vai receber a tarefa. Mesma população do modal de
// criação (users.list), com cache curto em memória.

import type { WebClient } from "@slack/web-api";

export type CollaboratorOption = {
  slackUserId: string;
  nome: string;
  email: string | null;
  cargo: string | null;
};

const CACHE_TTL_MS = 10 * 60 * 1000;

let cache: { at: number; users: CollaboratorOption[] } | null = null;

export function normalizeText(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

async function loadUsers(slack: WebClient): Promise<CollaboratorOption[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.users;
  }

  const allowedTeamId = process.env.SLACK_ALLOWED_TEAM_ID;
  const users: CollaboratorOption[] = [];
  let cursor: string | undefined;

  do {
    const res: any = await slack.users.list({ cursor, limit: 200 });

    for (const u of res.members ?? []) {
      if (
        u.deleted ||
        u.is_bot ||
        u.is_app_user ||
        u.id === "USLACKBOT" ||
        u.is_restricted ||
        u.is_ultra_restricted ||
        (allowedTeamId && u.team_id && u.team_id !== allowedTeamId)
      ) {
        continue;
      }

      users.push({
        slackUserId: u.id,
        nome: u.profile?.real_name || u.real_name || u.name || u.id,
        email: u.profile?.email ?? null,
        cargo: u.profile?.title || null,
      });
    }

    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);

  cache = { at: Date.now(), users };

  return users;
}

export function filterCollaborators(users: CollaboratorOption[], query: string) {
  const terms = normalizeText(query).split(/\s+/).filter(Boolean);

  if (!terms.length) {
    return [];
  }

  return users
    .filter(u => {
      const haystack = normalizeText(`${u.nome} ${u.email ?? ""}`);
      return terms.every(t => haystack.includes(t));
    })
    .slice(0, 10);
}

export async function searchCollaborators(slack: WebClient, query: string) {
  return filterCollaborators(await loadUsers(slack), query);
}

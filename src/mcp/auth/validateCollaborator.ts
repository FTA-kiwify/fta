import type { WebClient } from "@slack/web-api";
import { prisma } from "../../lib/prisma";

export async function validateCollaborator(
  slack: WebClient,
  slackUserId: string,
  collaboratorState = prisma.collaboratorState
) {
  if (!slackUserId || !slackUserId.trim()) {
    throw new Error("Identidade do colaborador invalida.");
  }

  const allowedTeamId = process.env.SLACK_ALLOWED_TEAM_ID;

  if (!allowedTeamId) {
    throw new Error("Workspace autorizado nao configurado.");
  }

  const response = await slack.users.info({
    user: slackUserId,
  });

  const user = response.user;

  if (
    !response.ok ||
    !user ||
    user.id !== slackUserId
  ) {
    throw new Error("Colaborador nao identificado.");
  }

  if (user.deleted) {
    throw new Error("Colaborador desativado no Slack.");
  }

  if (user.is_bot || user.is_app_user || user.id === "USLACKBOT") {
    throw new Error("Conta automatizada nao autorizada.");
  }

  if (user.team_id !== allowedTeamId) {
    throw new Error("Workspace nao autorizado.");
  }

  const state = await collaboratorState.findUnique({
    where: {
      slackUserId,
    },
    select: {
      status: true,
    },
  });

  const status = state?.status ?? "active";

  if (status !== "active" && status !== "backup") {
    throw new Error("Colaborador sem acesso ao FTA.");
  }

  return {
    slackUserId,
    name:
      user.real_name ||
      user.profile?.real_name ||
      user.name ||
      slackUserId,
    email: user.profile?.email ?? null,
    teamId: allowedTeamId,
    status,
  };
}

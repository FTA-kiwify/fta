import { test } from "node:test";
import assert from "node:assert/strict";
import type { WebClient } from "@slack/web-api";
import { validateCollaborator } from "../../src/mcp/auth/validateCollaborator";

const TEAM = "T_TESTE";
const USER = "U_TESTE";

process.env.SLACK_ALLOWED_TEAM_ID = TEAM;

function mockSlack(overrides = {}) {
  return {
    users: {
      info: async () => ({
        ok: true,
        user: {
          id: USER,
          team_id: TEAM,
          deleted: false,
          is_bot: false,
          is_app_user: false,
          real_name: "Colaborador Teste",
          profile: {
            email: "teste@example.com",
          },
          ...overrides,
        },
      }),
    },
  } as unknown as WebClient;
}

function mockState(status: string | null) {
  return {
    findUnique: async () =>
      status === null ? null : { status },
  } as unknown as NonNullable<
    Parameters<typeof validateCollaborator>[2]
  >;
}

test("Colaborador ativo autorizado", async () => {
  const result = await validateCollaborator(
    mockSlack(), USER, mockState("active")
  );

  assert.equal(result.slackUserId, USER);
  assert.equal(result.status, "active");
});

test("Colaborador em backup autorizado", async () => {
  const result = await validateCollaborator(
    mockSlack(), USER, mockState("backup")
  );

  assert.equal(result.status, "backup");
});

test("Sem registro de status considera ativo", async () => {
  const result = await validateCollaborator(
    mockSlack(), USER, mockState(null)
  );

  assert.equal(result.status, "active");
});

test("Colaborador inativo no FTA bloqueado", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack(), USER, mockState("inactive")
    ),
    /sem acesso ao FTA/
  );
});

test("Colaborador desativado no Slack bloqueado", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack({ deleted: true }),
      USER,
      mockState("active")
    ),
    /desativado no Slack/
  );
});

test("Outro workspace bloqueado", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack({ team_id: "T_EXTERNO" }),
      USER,
      mockState("active")
    ),
    /Workspace nao autorizado/
  );
});

test("Conta de bot bloqueada", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack({ is_bot: true }),
      USER,
      mockState("active")
    ),
    /Conta automatizada/
  );
});

test("Conta de aplicativo bloqueada", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack({ is_app_user: true }),
      USER,
      mockState("active")
    ),
    /Conta automatizada/
  );
});

test("Identidade divergente bloqueada", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack({ id: "U_OUTRO" }),
      USER,
      mockState("active")
    ),
    /Colaborador nao identificado/
  );
});

test("Identidade vazia bloqueada", async () => {
  await assert.rejects(
    validateCollaborator(
      mockSlack(), "", mockState("active")
    ),
    /Identidade do colaborador invalida/
  );
});

test("Falha no Slack impede autorizacao", async () => {
  const slack = {
    users: {
      info: async () => {
        throw new Error("Slack indisponivel");
      },
    },
  } as unknown as WebClient;

  await assert.rejects(
    validateCollaborator(
      slack, USER, mockState("active")
    ),
    /Slack indisponivel/
  );
});

test("Falha no banco impede autorizacao", async () => {
  const state = {
    findUnique: async () => {
      throw new Error("Banco indisponivel");
    },
  } as unknown as NonNullable<
    Parameters<typeof validateCollaborator>[2]
  >;

  await assert.rejects(
    validateCollaborator(mockSlack(), USER, state),
    /Banco indisponivel/
  );
});

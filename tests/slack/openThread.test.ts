import { test } from "node:test";
import assert from "node:assert/strict";
import type { WebClient } from "@slack/web-api";
import { openQuestionThread } from "../../src/services/openThread";

function setup() {
  const calls: string[] = [];

  const slack = {
    conversations: {
      open: async () => {
        calls.push("open");
        return { channel: { id: "D_TEST" } };
      },
    },
    chat: {
      postMessage: async () => {
        calls.push("message");
        return { ts: "123.456" };
      },
    },
  } as unknown as WebClient;

  const store = {
    findUnique: async () => ({
      id: "TASK_TEST",
      title: "Tarefa ficticia",
      responsible: "U_RESP",
      delegation: "U_DELEG",
      backupResponsible: "U_BACKUP",
      carbonCopies: [{ slackUserId: "U_COPY" }],
    }),
  } as unknown as NonNullable<
    Parameters<typeof openQuestionThread>[1]
  >;

  return {
    calls,
    run: (requestedBy: string) =>
      openQuestionThread({
        slack,
        taskId: "TASK_TEST",
        requestedBy,
      }, store),
  };
}

for (const actor of ["U_RESP", "U_DELEG", "U_COPY"]) {
  test(`Thread: ${actor} autorizado`, async () => {
    const { run, calls } = setup();
    const result = await run(actor);

    assert.equal(result.channelId, "D_TEST");
    assert.deepEqual(calls, ["open", "message", "message"]);
  });
}

for (const actor of ["U_BACKUP", "U_COLEGA", "U_EXTERNO", ""]) {
  test(`Thread: ${actor || "identidade vazia"} bloqueado`, async () => {
    const { run, calls } = setup();

    await assert.rejects(run(actor), /Sem permissao/);
    assert.equal(calls.length, 0);
  });
}

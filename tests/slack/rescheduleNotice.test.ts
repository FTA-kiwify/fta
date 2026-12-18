import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyTaskRescheduledGroup } from "../../src/services/notifyTaskRescheduledGroup";

function fakeSlack() {
  const posts: any[] = [];
  return {
    posts,
    slack: {
      conversations: { open: async () => ({ channel: { id: "G1" } }) },
      chat: { postMessage: async (m: any) => { posts.push(m); return { ts: "1.1" }; } },
    } as any,
  };
}

test("aviso de reprogramação cita quem reprogramou", async () => {
  const { slack, posts } = fakeSlack();
  await notifyTaskRescheduledGroup({
    slack, responsibleSlackId: "U_MI", delegationSlackId: "U_LA", carbonCopiesSlackIds: [],
    taskTitle: "X", newDateBr: "22/12/2026", actorSlackId: "U_LA",
  });
  assert.match(posts[0].text, /<@U_LA> reprogramou/);
});

test("sem quem reprogramou, mantém o comportamento antigo", async () => {
  const { slack, posts } = fakeSlack();
  await notifyTaskRescheduledGroup({
    slack, responsibleSlackId: "U_MI", delegationSlackId: "U_LA", carbonCopiesSlackIds: [],
    taskTitle: "X", newDateBr: "22/12/2026",
  });
  assert.match(posts[0].text, /<@U_MI> reprogramou/);
});

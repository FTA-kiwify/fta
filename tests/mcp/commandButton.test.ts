import { test } from "node:test";
import assert from "node:assert/strict";

process.env.PORTAL_SESSION_SECRET = "segredo-teste";

import { handleCommandButton } from "../../src/mcp/slackBot/commandHandler";
import { signMcpToken, nowSeconds } from "../../src/mcp/auth/tokens";

const log = { error: () => undefined };

function captureFetch() {
  const bodies: any[] = [];
  (globalThis as any).fetch = async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true } as any;
  };
  return bodies;
}

test("botão de outra pessoa não executa", async () => {
  const bodies = captureFetch();
  const token = signMcpToken({ t: "cmd", sub: "U_DONO", tool: "fta_criar_tarefa", args: {}, exp: nowSeconds() + 60 });

  await handleCommandButton({
    slack: {} as any,
    log,
    payload: { user: { id: "U_OUTRO" }, response_url: "https://x", actions: [{ action_id: "fta_cmd_confirm", value: token }] },
  });

  assert.match(bodies[0].text, /Só quem fez o pedido/);
  assert.equal(bodies[0].replace_original, false);
});

test("pedido expirado ou adulterado não executa", async () => {
  const bodies = captureFetch();
  const expired = signMcpToken({ t: "cmd", sub: "U_DONO", tool: "fta_criar_tarefa", args: {}, exp: nowSeconds() - 1 });

  for (const value of [expired, expired.replace(/.$/, "x"), "lixo"]) {
    await handleCommandButton({
      slack: {} as any,
      log,
      payload: { user: { id: "U_DONO" }, response_url: "https://x", actions: [{ action_id: "fta_cmd_confirm", value }] },
    });
  }

  assert.equal(bodies.length, 3);
  assert.ok(bodies.every(b => /expirou/.test(b.text)));
});

test("cancelar não altera nada", async () => {
  const bodies = captureFetch();
  const token = signMcpToken({ t: "cmd", sub: "U_DONO", tool: "fta_cancelar_tarefa", args: { tarefa_id: "x" }, exp: nowSeconds() + 60 });

  await handleCommandButton({
    slack: {} as any,
    log,
    payload: { user: { id: "U_DONO" }, response_url: "https://x", actions: [{ action_id: "fta_cmd_cancel", value: token }] },
  });

  assert.match(bodies[0].text, /Pedido cancelado/);
});

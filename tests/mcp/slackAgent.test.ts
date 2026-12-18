import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { runMentionAgent, _resetPendingForTests, type ToolCaller } from "../../src/mcp/slackBot/agent";
import type { AnthropicResponse, CallModel } from "../../src/mcp/slackBot/anthropic";

const ARGS = { titulo: "Revisar extrato", responsavel_id: "U081H3HHDQS", prazo: "2026-12-21" };

function fakeTools() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const tools: ToolCaller = {
    listTools: async () => [{ name: "fta_criar_tarefa", input_schema: { type: "object" } }],
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (args.confirmar === true) {
        return { text: JSON.stringify({ status: "CRIADA", id: "t1" }), isError: false };
      }
      return { text: JSON.stringify({ status: "AGUARDANDO_CONFIRMACAO" }), isError: false };
    },
  };

  return { tools, calls };
}

// Modelo roteirizado: primeiro chama a ferramenta com os args dados, depois responde texto.
function scriptedModel(input: Record<string, unknown>): CallModel {
  let step = 0;
  return async () => {
    step++;
    if (step === 1) {
      return {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "x1", name: "fta_criar_tarefa", input }],
      } as AnthropicResponse;
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } as AnthropicResponse;
  };
}

const base = {
  system: "s",
  thread: [{ authorId: "U1", authorName: "Larissa", text: "@FTA cria pra Mi", isBot: false }],
  threadKey: "C1:111:U1",
};

beforeEach(() => _resetPendingForTests());

test("modelo não consegue confirmar na mesma mensagem em que pediu", async () => {
  const { tools, calls } = fakeTools();

  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS, confirmar: true }), currentEventTs: "1" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.confirmar, undefined, "confirmar sem resumo prévio vira resumo");
});

test("resumo numa mensagem e 'sim' na seguinte executa", async () => {
  const { tools, calls } = fakeTools();

  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS }), currentEventTs: "1" });
  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS, confirmar: true }), currentEventTs: "2" });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.confirmar, true);
});

test("confirmar com parâmetros diferentes do resumo não executa", async () => {
  const { tools, calls } = fakeTools();

  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS }), currentEventTs: "1" });
  await runMentionAgent({
    ...base,
    tools,
    callModel: scriptedModel({ ...ARGS, prazo: "2026-12-30", confirmar: true }),
    currentEventTs: "2",
  });

  assert.equal(calls[1].args.confirmar, undefined);
});

test("confirmação de outra pessoa (outra chave de thread) não vale", async () => {
  const { tools, calls } = fakeTools();

  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS }), currentEventTs: "1" });
  await runMentionAgent({
    ...base,
    threadKey: "C1:111:U_OUTRA",
    tools,
    callModel: scriptedModel({ ...ARGS, confirmar: true }),
    currentEventTs: "2",
  });

  assert.equal(calls[1].args.confirmar, undefined);
});

test("depois de executar, o mesmo 'sim' não cria de novo", async () => {
  const { tools, calls } = fakeTools();

  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS }), currentEventTs: "1" });
  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS, confirmar: true }), currentEventTs: "2" });
  await runMentionAgent({ ...base, tools, callModel: scriptedModel({ ...ARGS, confirmar: true }), currentEventTs: "3" });

  assert.equal(calls[1].args.confirmar, true);
  assert.equal(calls[2].args.confirmar, undefined);
});

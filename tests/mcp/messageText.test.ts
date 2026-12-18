import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || "xoxb-teste";

import { stripAppSignature, replaceMentions, buildShortcutPrefill } from "../../src/mcp/slackBot/messageText";
import { parseCommand } from "../../src/mcp/slackBot/commandParser";

const BOT = "U0B98HF7763";
const MI = "U081H3HHDQS";
const ME = "U07QQ71QGKH";
const resolveName = async (id: string) => ({ [MI]: "Michele Montor", [ME]: "Larissa Bittar" } as Record<string, string>)[id] ?? id;
const RAW = `<@${BOT}> cria uma atividade para <@${MI}> revisar extrato FIDC até segunda asap *O envio foi feito usando* <@U0AS02S0DM3>`;

test("tira a assinatura do app", () => {
  assert.equal(
    stripAppSignature(RAW),
    `<@${BOT}> cria uma atividade para <@${MI}> revisar extrato FIDC até segunda asap`
  );
  assert.equal(stripAppSignature("texto normal"), "texto normal");
});

test("comando com assinatura gera título limpo", () => {
  const c = parseCommand(stripAppSignature(RAW), { botUserId: BOT, authorId: ME, todayIso: "2026-12-18" }) as any;
  assert.equal(c.title, "Revisar extrato FIDC");
});

test("menções viram nomes e o bot some", () => {
  const out = replaceMentions(`<@${BOT}> fala com <@${MI}|michele> e <@${ME}>`, { [MI]: "Michele Montor", [ME]: "Larissa Bittar" }, { dropIds: [BOT] });
  assert.equal(out, "fala com @Michele Montor e @Larissa Bittar");
});

test("atalho: preenche título curto, responsável, prazo e urgência com nomes legíveis", async () => {
  const slack: any = { auth: { test: async () => ({ user_id: BOT }) } };
  const prefill = await buildShortcutPrefill({ slack, rawText: RAW, authorId: ME, clickerId: ME, resolveName });

  assert.equal(prefill.initialTitle, "Revisar extrato FIDC");
  assert.equal((prefill as any).initialResponsible, MI);
  assert.equal((prefill as any).initialDueDate?.length, 10);
  assert.equal((prefill as any).initialUrgency, "asap");
  assert.ok(!/U0B98HF7763|U0AS02S0DM3|<@/.test(prefill.initialDescription), prefill.initialDescription);
  assert.ok(!/O envio foi feito/.test(prefill.initialDescription));
});

test("atalho em mensagem comum usa a primeira frase como título", async () => {
  const slack: any = { auth: { test: async () => ({ user_id: BOT }) } };
  const prefill = await buildShortcutPrefill({
    slack,
    rawText: "[Teste FTA] Mi, precisamos revisar o extrato FIDC de dezembro antes do fechamento. Depois vemos o resto.",
    authorId: null,
    clickerId: ME,
    resolveName,
  });
  assert.equal(prefill.initialTitle, "[Teste FTA] Mi, precisamos revisar o extrato FIDC de dezembro antes do fechamento.");
  assert.equal((prefill as any).initialResponsible, undefined);
});

test("atalho liga a tarefa à thread da mensagem", async () => {
  const slack: any = { auth: { test: async () => ({ user_id: BOT }) } };
  const prefill = await buildShortcutPrefill({
    slack, rawText: "Mi, revisa isso", authorId: null, clickerId: ME, resolveName,
    channelId: "C0CUSPY5SRW", threadTs: "1797607951.514929",
  });
  assert.match(prefill.initialDescription, /fta-thread:C0CUSPY5SRW:1797607951\.514929/);
});

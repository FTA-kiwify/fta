import { test } from "node:test";
import assert from "node:assert/strict";
import { fastify } from "fastify";
import formbody from "@fastify/formbody";
import { computeNextRecurrence } from "../../src/services/createNextRecurringTaskFromCompleted";
import { computeSlackSignature, isValidSlackSignature, registerSlackSignatureCheck } from "../../src/lib/slackSignature";

const d = (iso: string) => new Date(`${iso}T03:00:00.000Z`);
const iso = (x: Date) => x.toISOString().slice(0, 10);

test("recorrência normal em dia: segue o ritmo", () => {
  const r = computeNextRecurrence(d("2026-12-14"), "weekly" as any, "2026-12-14");
  assert.equal(iso(r.nextTerm), "2026-12-21");
});

test("mensal concluída com atraso não nasce no passado", () => {
  // âncora 05/11, concluída em 18/12 -> 05/12 já passou -> 05/01
  const r = computeNextRecurrence(d("2026-11-05"), "monthly" as any, "2026-12-18");
  assert.equal(iso(r.nextAnchor), "2027-01-05");
  assert.ok(iso(r.nextTerm) >= "2026-12-18");
});

test("semanal com 3 semanas de atraso vai para a próxima semana válida", () => {
  const r = computeNextRecurrence(d("2026-11-23"), "weekly" as any, "2026-12-18");
  assert.equal(iso(r.nextTerm), "2026-12-21");
});

test("diária com prazo antigo vai para o próximo dia útil a partir de hoje", () => {
  const r = computeNextRecurrence(d("2026-12-10"), "daily" as any, "2026-12-18");
  assert.equal(iso(r.nextTerm), "2026-12-18");
});

test("fim de semana: recua para sexta, mas nunca para o passado", () => {
  // hoje sábado 19/12, âncora domingo 20/12 -> sexta 18 é passado -> segunda 21
  const r = computeNextRecurrence(d("2026-12-13"), "weekly" as any, "2026-12-19");
  assert.equal(iso(r.nextAnchor), "2026-12-20");
  assert.equal(iso(r.nextTerm), "2026-12-21");
});

test("assinatura do Slack: válida, inválida, antiga", () => {
  const secret = "s3cr3t";
  const ts = String(Math.floor(Date.now() / 1000));
  const body = "payload=%7B%7D";
  const sig = computeSlackSignature(secret, ts, body);
  assert.equal(isValidSlackSignature({ secret, timestamp: ts, signature: sig, rawBody: body }), true);
  assert.equal(isValidSlackSignature({ secret, timestamp: ts, signature: sig, rawBody: body + "x" }), false);
  const old = String(Number(ts) - 3600);
  assert.equal(isValidSlackSignature({ secret, timestamp: old, signature: computeSlackSignature(secret, old, body), rawBody: body }), false);
});

async function slackApp() {
  const app = fastify();
  app.register(async scoped => {
    registerSlackSignatureCheck(scoped);
    scoped.register(formbody);
    scoped.post("/interactive", async req => ({ got: (req.body as any)?.payload ?? null }));
    scoped.post("/events", async req => ({ got: (req.body as any)?.type ?? null }));
  }, { prefix: "/slack" });
  await app.ready();
  return app;
}

test("rotas do Slack: sem segredo configurado continuam funcionando (como antes)", async () => {
  delete process.env.SLACK_SIGNING_SECRET;
  const app = await slackApp();
  const res = await app.inject({ method: "POST", url: "/slack/interactive", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "payload=abc" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().got, "abc");
});

test("rotas do Slack: com segredo, recusa falsificação e aceita o Slack de verdade", async () => {
  process.env.SLACK_SIGNING_SECRET = "segredo";
  const app = await slackApp();

  const forged = await app.inject({ method: "POST", url: "/slack/interactive", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "payload=abc" });
  assert.equal(forged.statusCode, 401);

  const ts = String(Math.floor(Date.now() / 1000));
  const form = "payload=abc";
  const ok = await app.inject({
    method: "POST", url: "/slack/interactive",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": computeSlackSignature("segredo", ts, form) },
    payload: form,
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().got, "abc", "o corpo continua sendo lido normalmente");

  const json = JSON.stringify({ type: "event_callback" });
  const ev = await app.inject({
    method: "POST", url: "/slack/events",
    headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": computeSlackSignature("segredo", ts, json) },
    payload: json,
  });
  assert.equal(ev.statusCode, 200);
  assert.equal(ev.json().got, "event_callback");
  delete process.env.SLACK_SIGNING_SECRET;
});

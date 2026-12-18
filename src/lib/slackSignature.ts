// src/lib/slackSignature.ts
//
// Confere se uma requisição em /slack/* veio mesmo do Slack
// (assinatura HMAC com o "Signing Secret" do app).
// Sem isso, qualquer pessoa na internet poderia simular um clique de
// botão ou um evento em nome de qualquer colaborador.
//
// Ativação: basta configurar SLACK_SIGNING_SECRET no Render.
// Sem a variável, só registra um aviso e deixa passar (comportamento antigo),
// para nada parar de funcionar antes da configuração.

import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const MAX_AGE_SECONDS = 60 * 5;

export function computeSlackSignature(secret: string, timestamp: string, rawBody: string) {
  return (
    "v0=" +
    crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex")
  );
}

export function isValidSlackSignature(args: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds?: number;
}) {
  const { secret, timestamp, signature, rawBody } = args;

  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;

  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > MAX_AGE_SECONDS) return false;

  const expected = computeSlackSignature(secret, timestamp, rawBody);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

let warned = false;

// Registra os ganchos no escopo das rotas do Slack (antes de registrá-las).
export function registerSlackSignatureCheck(app: FastifyInstance) {
  // Guarda o corpo original (a assinatura é calculada sobre ele).
  app.addHook("preParsing", async (request, _reply, payload) => {
    const chunks: Buffer[] = [];
    for await (const chunk of payload) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const raw = Buffer.concat(chunks);
    (request as any).slackRawBody = raw.toString("utf8");
    return Readable.from(raw);
  });

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = process.env.SLACK_SIGNING_SECRET;

    if (!secret) {
      if (!warned) {
        warned = true;
        request.log.warn(
          "[slack] SLACK_SIGNING_SECRET não configurado: requisições do Slack NÃO estão sendo verificadas."
        );
      }
      return;
    }

    const ok = isValidSlackSignature({
      secret,
      timestamp: request.headers["x-slack-request-timestamp"] as string | undefined,
      signature: request.headers["x-slack-signature"] as string | undefined,
      rawBody: (request as any).slackRawBody ?? "",
    });

    if (!ok) {
      request.log.warn({ url: request.url }, "[slack] assinatura inválida: requisição recusada");
      return reply.code(401).send({ ok: false, error: "invalid_signature" });
    }
  });
}

// src/mcp/auth/tokens.ts
//
// Tokens assinados (HMAC) usados pelo OAuth do MCP.
//
// Não guardamos nada no banco: cliente registrado, código de autorização,
// access token e refresh token carregam os próprios dados e são validados
// pela assinatura. A chave é derivada do PORTAL_SESSION_SECRET, então não
// é preciso criar variável de ambiente nova no Render.

import crypto from "node:crypto";

const PREFIX = "fta1";

export type McpClientPayload = {
  t: "client";
  redirectUris: string[];
  name: string;
  iat: number;
};

export type McpCodePayload = {
  t: "code";
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  sub: string;
  name: string;
  email: string | null;
  jti: string;
  exp: number;
};

export type McpAccessPayload = {
  t: "access";
  sub: string;
  name: string;
  email: string | null;
  clientId: string;
  exp: number;
};

export type McpRefreshPayload = {
  t: "refresh";
  sub: string;
  name: string;
  email: string | null;
  clientId: string;
  exp: number;
};

export type McpCsrfPayload = {
  t: "csrf";
  sub: string;
  exp: number;
};

// Pedido do @FTA no Slack aguardando o clique em "Confirmar".
export type McpSlackCommandPayload = {
  t: "cmd";
  sub: string; // quem pediu (só essa pessoa pode confirmar)
  tool: string;
  args: Record<string, unknown>;
  exp: number;
};

type AnyPayload =
  | McpSlackCommandPayload
  | McpClientPayload
  | McpCodePayload
  | McpAccessPayload
  | McpRefreshPayload
  | McpCsrfPayload;

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hora
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 dias
export const CODE_TTL_SECONDS = 5 * 60; // 5 minutos
export const CSRF_TTL_SECONDS = 15 * 60; // 15 minutos

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function signingKey(secretOverride?: string) {
  const base = secretOverride ?? process.env.PORTAL_SESSION_SECRET;

  if (!base) {
    throw new Error("Missing env: PORTAL_SESSION_SECRET");
  }

  // Deriva uma chave própria do MCP para não reaproveitar
  // diretamente a chave das sessões do portal.
  return crypto
    .createHmac("sha256", base)
    .update("fta-mcp-v1-signing-key")
    .digest();
}

function hmac(data: string, secretOverride?: string) {
  return crypto
    .createHmac("sha256", signingKey(secretOverride))
    .update(data)
    .digest("base64url");
}

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);

  if (ab.length !== bb.length) {
    return false;
  }

  return crypto.timingSafeEqual(ab, bb);
}

export function signMcpToken(
  payload: AnyPayload,
  secretOverride?: string
) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );

  return `${PREFIX}.${body}.${hmac(`${PREFIX}.${body}`, secretOverride)}`;
}

export function verifyMcpToken<T extends AnyPayload["t"]>(
  token: string | undefined | null,
  expectedType: T,
  secretOverride?: string
): Extract<AnyPayload, { t: T }> | null {
  if (!token || typeof token !== "string") {
    return null;
  }

  const parts = token.split(".");

  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return null;
  }

  const [prefix, body, sig] = parts;

  let expected: string;

  try {
    expected = hmac(`${prefix}.${body}`, secretOverride);
  } catch {
    return null;
  }

  if (!safeEqual(sig, expected)) {
    return null;
  }

  let payload: any;

  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!payload || payload.t !== expectedType) {
    return null;
  }

  if (typeof payload.exp === "number" && payload.exp < nowSeconds()) {
    return null;
  }

  return payload;
}

// PKCE (S256): o cliente manda code_challenge no /authorize e
// code_verifier no /token. Conferimos que um bate com o outro.
export function pkceChallengeFromVerifier(verifier: string) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

export function verifyPkce(verifier: string, challenge: string) {
  if (!verifier || verifier.length < 43 || verifier.length > 128) {
    return false;
  }

  return safeEqual(pkceChallengeFromVerifier(verifier), challenge);
}

export function randomId() {
  return crypto.randomBytes(16).toString("base64url");
}

// Códigos de autorização só podem ser usados uma vez.
// O Render roda uma instância só, então guardar em memória é suficiente.
const usedCodes = new Map<string, number>();

export function markCodeAsUsed(jti: string, exp: number) {
  const now = nowSeconds();

  for (const [key, expiry] of usedCodes) {
    if (expiry < now) {
      usedCodes.delete(key);
    }
  }

  if (usedCodes.has(jti)) {
    return false;
  }

  usedCodes.set(jti, exp);

  return true;
}

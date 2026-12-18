// src/mcp/loginReturn.ts
//
// Quando alguém conecta o FTA no Claude sem estar logado no portal,
// guardamos para onde voltar depois do login com o Slack.
// O login normal do portal não muda: sem esse cookie, tudo segue para /portal.

import type { FastifyReply, FastifyRequest } from "fastify";
import { parseCookies } from "../portal/auth";

export const MCP_RETURN_COOKIE = "fta_mcp_return";

const AUTHORIZE_PATH = "/mcp/oauth/authorize";

function isSafeReturnPath(path: string | undefined | null): path is string {
  return (
    typeof path === "string" &&
    path.startsWith(`${AUTHORIZE_PATH}?`) &&
    !path.includes("\\") &&
    path.length <= 4000
  );
}

function cookieFlags() {
  const isProd = process.env.NODE_ENV === "production";
  return ["Path=/", "HttpOnly", "SameSite=Lax", ...(isProd ? ["Secure"] : [])];
}

export function setMcpReturnCookie(reply: FastifyReply, path: string) {
  if (!isSafeReturnPath(path)) {
    return;
  }

  reply.header(
    "Set-Cookie",
    [
      `${MCP_RETURN_COOKIE}=${encodeURIComponent(path)}`,
      "Max-Age=900",
      ...cookieFlags(),
    ].join("; ")
  );
}

// Lê e apaga o cookie. Devolve o caminho de volta, ou null.
export function consumeMcpReturnPath(
  request: FastifyRequest,
  reply: FastifyReply
): string | null {
  const cookies = parseCookies(request.headers.cookie);
  const value = cookies[MCP_RETURN_COOKIE];

  if (!value) {
    return null;
  }

  reply.header(
    "Set-Cookie",
    [`${MCP_RETURN_COOKIE}=`, "Max-Age=0", ...cookieFlags()].join("; ")
  );

  return isSafeReturnPath(value) ? value : null;
}

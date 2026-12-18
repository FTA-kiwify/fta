// src/mcp/config.ts
import type { FastifyRequest } from "fastify";

// Endereço público do FTA (ex.: https://ftatest.onrender.com).
// Ordem: MCP_PUBLIC_URL (opcional) > RENDER_EXTERNAL_URL (o Render
// preenche sozinho) > endereço da própria requisição.
export function getPublicBaseUrl(request?: FastifyRequest) {
  const fromEnv =
    process.env.MCP_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;

  if (fromEnv) {
    return fromEnv.replace(/\/+$/, "");
  }

  if (!request) {
    return "http://localhost:3030";
  }

  const proto =
    (request.headers["x-forwarded-proto"] as string | undefined)
      ?.split(",")[0]
      ?.trim() || request.protocol;

  return `${proto}://${request.headers.host}`;
}

export function getMcpResourceUrl(request?: FastifyRequest) {
  return `${getPublicBaseUrl(request)}/mcp`;
}

// Só aceitamos devolver o código de autorização para endereços conhecidos:
// o Claude (claude.ai / claude.com) e aplicativos rodando no próprio
// computador da pessoa (localhost), como o Claude Desktop e o Claude Code.
const DEFAULT_ALLOWED_HTTPS_HOSTS = ["claude.ai", "claude.com"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function allowedHttpsHosts() {
  const extra = (process.env.MCP_ALLOWED_REDIRECT_HOSTS || "")
    .split(",")
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);

  return [...DEFAULT_ALLOWED_HTTPS_HOSTS, ...extra];
}

export function isAllowedRedirectUri(raw: string) {
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    return false;
  }

  if (url.hash) {
    return false;
  }

  const host = url.hostname.toLowerCase();

  if (url.protocol === "https:") {
    return allowedHttpsHosts().some(
      allowed => host === allowed || host.endsWith(`.${allowed}`)
    );
  }

  if (url.protocol === "http:") {
    return LOCAL_HOSTS.includes(host);
  }

  return false;
}

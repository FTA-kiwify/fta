// src/mcp/oauthRoutes.ts
//
// OAuth do MCP: é o "login" que o Claude faz quando alguém conecta o FTA.
// A pessoa entra com o Slack (o mesmo login do portal), confirma e o
// Claude recebe um token que age em nome dela.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import formbody from "@fastify/formbody";
import {
  PORTAL_COOKIE_NAME,
  parseCookies,
  verifyPortalSession,
} from "../portal/auth";
import { getMcpResourceUrl, getPublicBaseUrl, isAllowedRedirectUri } from "./config";
import { setMcpReturnCookie } from "./loginReturn";
import { getWriteMode } from "./writeGate";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  CODE_TTL_SECONDS,
  CSRF_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  markCodeAsUsed,
  nowSeconds,
  randomId,
  signMcpToken,
  verifyMcpToken,
  verifyPkce,
} from "./auth/tokens";

export type McpCollaboratorCheck = (slackUserId: string) => Promise<{
  slackUserId: string;
  name: string;
  email: string | null;
}>;

export type McpOAuthDeps = {
  // Confere no Slack + banco se a pessoa pode usar o FTA (ativo ou backup).
  validateCollaborator: McpCollaboratorCheck;
  // Registro de auditoria (não pode derrubar o fluxo se falhar).
  audit?: (args: {
    slackUserId: string;
    userName?: string | null;
    userEmail?: string | null;
    action: string;
    metadata?: unknown;
  }) => Promise<void>;
};

const SCOPE = "fta";

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#f5f6f8; margin:0; display:flex; min-height:100vh; align-items:center; justify-content:center; color:#1f2328; }
  .card { background:#fff; border-radius:14px; box-shadow:0 4px 24px rgba(0,0,0,.08); padding:32px; max-width:440px; width:calc(100% - 48px); }
  h1 { font-size:20px; margin:0 0 12px; }
  p { line-height:1.5; margin:0 0 14px; color:#444; }
  ul { margin:0 0 18px; padding-left:20px; color:#444; line-height:1.6; }
  .actions { display:flex; gap:10px; margin-top:20px; }
  .btn { flex:1; display:inline-block; text-align:center; padding:11px 16px; border-radius:8px; border:0; font-size:15px; cursor:pointer; text-decoration:none; }
  .primary { background:#1f6feb; color:#fff; }
  .secondary { background:#eef0f3; color:#1f2328; }
  .muted { font-size:13px; color:#777; }
</style>
</head>
<body><div class="card">${body}</div></body>
</html>`;
}

function errorPage(reply: FastifyReply, status: number, message: string) {
  return reply
    .code(status)
    .type("text/html")
    .send(
      page(
        "FTA - não foi possível conectar",
        `<h1>Não foi possível conectar</h1><p>${escapeHtml(message)}</p>`
      )
    );
}

type AuthorizeParams = {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
};

// Valida os parâmetros do /authorize. Devolve o cliente e o redirect,
// ou uma mensagem de erro para mostrar na tela.
function validateAuthorizeParams(params: AuthorizeParams) {
  const client = verifyMcpToken(params.client_id, "client");

  if (!client) {
    return { error: "Aplicativo não reconhecido. Remova e adicione o conector de novo." } as const;
  }

  const redirectUri = params.redirect_uri ?? "";

  if (
    !redirectUri ||
    !client.redirectUris.includes(redirectUri) ||
    !isAllowedRedirectUri(redirectUri)
  ) {
    return { error: "Endereço de retorno não autorizado." } as const;
  }

  if (params.response_type !== "code") {
    return { error: "Tipo de resposta não suportado." } as const;
  }

  if (
    !params.code_challenge ||
    params.code_challenge_method !== "S256" ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge)
  ) {
    return { error: "Pedido de conexão inválido (PKCE)." } as const;
  }

  return { client, redirectUri, codeChallenge: params.code_challenge } as const;
}

function getPortalSession(request: FastifyRequest) {
  const cookies = parseCookies(request.headers.cookie);
  return verifyPortalSession(cookies[PORTAL_COOKIE_NAME]);
}

function redirectWith(
  reply: FastifyReply,
  redirectUri: string,
  params: Record<string, string | undefined>
) {
  const url = new URL(redirectUri);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }

  return reply.redirect(url.toString());
}

function tokenError(
  reply: FastifyReply,
  error: string,
  description: string,
  status = 400
) {
  return reply
    .code(status)
    .header("Cache-Control", "no-store")
    .send({ error, error_description: description });
}

function issueTokens(args: {
  sub: string;
  name: string;
  email: string | null;
  clientId: string;
}) {
  const now = nowSeconds();

  const accessToken = signMcpToken({
    t: "access",
    sub: args.sub,
    name: args.name,
    email: args.email,
    clientId: args.clientId,
    exp: now + ACCESS_TOKEN_TTL_SECONDS,
  });

  const refreshToken = signMcpToken({
    t: "refresh",
    sub: args.sub,
    name: args.name,
    email: args.email,
    clientId: args.clientId,
    exp: now + REFRESH_TOKEN_TTL_SECONDS,
  });

  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: SCOPE,
  };
}

export async function mcpOAuthRoutes(app: FastifyInstance, deps: McpOAuthDeps) {
  // O /token recebe formulário (application/x-www-form-urlencoded).
  // Registrado só dentro deste plugin, não afeta as outras rotas.
  app.register(formbody);

  const audit = async (args: Parameters<NonNullable<McpOAuthDeps["audit"]>>[0]) => {
    try {
      await deps.audit?.(args);
    } catch {
      // auditoria nunca derruba o fluxo
    }
  };

  // ---------------------------------------------------------------
  // Metadados (o Claude lê isso para descobrir como fazer login)
  // ---------------------------------------------------------------

  const protectedResourceMetadata = async (request: FastifyRequest) => ({
    resource: getMcpResourceUrl(request),
    authorization_servers: [getPublicBaseUrl(request)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "FTA Kiwify",
  });

  app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);

  app.get("/.well-known/oauth-authorization-server", async request => {
    const base = getPublicBaseUrl(request);

    return {
      issuer: base,
      authorization_endpoint: `${base}/mcp/oauth/authorize`,
      token_endpoint: `${base}/mcp/oauth/token`,
      registration_endpoint: `${base}/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
    };
  });

  // ---------------------------------------------------------------
  // Registro do aplicativo (o Claude se registra sozinho)
  // ---------------------------------------------------------------

  app.post("/mcp/oauth/register", async (request, reply) => {
    const body = (request.body ?? {}) as {
      redirect_uris?: unknown;
      client_name?: unknown;
      token_endpoint_auth_method?: unknown;
    };

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string")
      : [];

    if (!redirectUris.length || redirectUris.length > 10) {
      return reply.code(400).send({
        error: "invalid_redirect_uri",
        error_description: "Informe ao menos um redirect_uri.",
      });
    }

    const notAllowed = redirectUris.filter(u => !isAllowedRedirectUri(u));

    if (notAllowed.length) {
      return reply.code(400).send({
        error: "invalid_redirect_uri",
        error_description: `Endereço de retorno não autorizado: ${notAllowed.join(", ")}`,
      });
    }

    const name =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 100)
        : "Aplicativo MCP";

    const issuedAt = nowSeconds();

    const clientId = signMcpToken({
      t: "client",
      redirectUris,
      name,
      iat: issuedAt,
    });

    return reply.code(201).send({
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  // ---------------------------------------------------------------
  // Tela de autorização
  // ---------------------------------------------------------------

  app.get("/mcp/oauth/authorize", async (request, reply) => {
    const params = (request.query ?? {}) as AuthorizeParams;
    const checked = validateAuthorizeParams(params);

    if ("error" in checked) {
      return errorPage(reply, 400, checked.error as string);
    }

    const session = getPortalSession(request);

    if (!session) {
      // Guarda este endereço e manda para o login do Slack.
      // Depois do login, o portal devolve a pessoa para cá.
      setMcpReturnCookie(reply, request.url);

      return reply.type("text/html").send(
        page(
          "FTA - conectar",
          `<h1>Conectar o FTA</h1>
           <p>Para conectar o FTA ao <strong>${escapeHtml(checked.client.name)}</strong>, entre com a sua conta do Slack da Kiwify.</p>
           <div class="actions"><a class="btn primary" href="/auth/slack">Entrar com o Slack</a></div>`
        )
      );
    }

    const csrf = signMcpToken({
      t: "csrf",
      sub: session.slackUserId,
      exp: nowSeconds() + CSRF_TTL_SECONDS,
    });

    const hidden = Object.entries({
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      code_challenge_method: params.code_challenge_method,
      response_type: params.response_type,
      state: params.state,
      scope: params.scope,
      resource: params.resource,
      csrf,
    })
      .filter(([, v]) => v !== undefined)
      .map(
        ([k, v]) =>
          `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`
      )
      .join("");

    const redirectHost = new URL(checked.redirectUri).host;

    return reply.type("text/html").send(
      page(
        "FTA - autorizar acesso",
        `<h1>Autorizar acesso ao FTA</h1>
         <p>Olá, <strong>${escapeHtml(session.name)}</strong>. O <strong>${escapeHtml(checked.client.name)}</strong> quer acessar o FTA em seu nome.</p>
         <ul>
           <li>Ver as suas tarefas e as que você delegou</li>
           <li>Ver detalhes das tarefas que você já pode ver no portal</li>
           ${getWriteMode() !== "off" ? "<li>Criar, delegar, concluir, reprogramar e cancelar tarefas em seu nome (sempre pedindo sua confirmação antes)</li>" : ""}
         </ul>
         <p class="muted">Ele terá as mesmas permissões que você tem no portal. Destino: ${escapeHtml(redirectHost)}</p>
         <form method="post" action="/mcp/oauth/authorize">
           ${hidden}
           <div class="actions">
             <button class="btn secondary" type="submit" name="decision" value="deny">Cancelar</button>
             <button class="btn primary" type="submit" name="decision" value="allow">Autorizar</button>
           </div>
         </form>`
      )
    );
  });

  app.post("/mcp/oauth/authorize", async (request, reply) => {
    const body = (request.body ?? {}) as AuthorizeParams & {
      csrf?: string;
      decision?: string;
    };

    const checked = validateAuthorizeParams(body);

    if ("error" in checked) {
      return errorPage(reply, 400, checked.error as string);
    }

    const session = getPortalSession(request);

    if (!session) {
      return errorPage(reply, 401, "Sua sessão expirou. Tente conectar de novo.");
    }

    const csrf = verifyMcpToken(body.csrf, "csrf");

    if (!csrf || csrf.sub !== session.slackUserId) {
      return errorPage(reply, 400, "Pedido expirado. Tente conectar de novo.");
    }

    if (body.decision !== "allow") {
      return redirectWith(reply, checked.redirectUri, {
        error: "access_denied",
        state: body.state,
      });
    }

    let collaborator;

    try {
      collaborator = await deps.validateCollaborator(session.slackUserId);
    } catch (err) {
      request.log.warn({ err }, "MCP authorize: colaborador recusado");

      return errorPage(
        reply,
        403,
        err instanceof Error ? err.message : "Colaborador sem acesso ao FTA."
      );
    }

    const exp = nowSeconds() + CODE_TTL_SECONDS;

    const code = signMcpToken({
      t: "code",
      clientId: body.client_id!,
      redirectUri: checked.redirectUri,
      codeChallenge: checked.codeChallenge,
      sub: collaborator.slackUserId,
      name: collaborator.name,
      email: collaborator.email,
      jti: randomId(),
      exp,
    });

    await audit({
      slackUserId: collaborator.slackUserId,
      userName: collaborator.name,
      userEmail: collaborator.email,
      action: "MCP_AUTHORIZED",
      metadata: {
        client: checked.client.name,
        redirectHost: new URL(checked.redirectUri).host,
      },
    });

    return redirectWith(reply, checked.redirectUri, {
      code,
      state: body.state,
    });
  });

  // ---------------------------------------------------------------
  // Troca de código por token, e renovação do token
  // ---------------------------------------------------------------

  app.post("/mcp/oauth/token", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, string | undefined>;

    if (body.grant_type === "authorization_code") {
      const code = verifyMcpToken(body.code, "code");

      if (!code) {
        return tokenError(reply, "invalid_grant", "Código inválido ou expirado.");
      }

      if (body.client_id && body.client_id !== code.clientId) {
        return tokenError(reply, "invalid_grant", "Código de outro aplicativo.");
      }

      if (body.redirect_uri && body.redirect_uri !== code.redirectUri) {
        return tokenError(reply, "invalid_grant", "redirect_uri diferente.");
      }

      if (!verifyPkce(body.code_verifier ?? "", code.codeChallenge)) {
        return tokenError(reply, "invalid_grant", "PKCE inválido.");
      }

      if (!markCodeAsUsed(code.jti, code.exp)) {
        return tokenError(reply, "invalid_grant", "Código já utilizado.");
      }

      return reply
        .header("Cache-Control", "no-store")
        .send(
          issueTokens({
            sub: code.sub,
            name: code.name,
            email: code.email,
            clientId: code.clientId,
          })
        );
    }

    if (body.grant_type === "refresh_token") {
      const refresh = verifyMcpToken(body.refresh_token, "refresh");

      if (!refresh) {
        return tokenError(reply, "invalid_grant", "Token de renovação inválido ou expirado.");
      }

      if (body.client_id && body.client_id !== refresh.clientId) {
        return tokenError(reply, "invalid_grant", "Token de outro aplicativo.");
      }

      // Na renovação conferimos de novo se a pessoa ainda pode usar o FTA.
      let collaborator;

      try {
        collaborator = await deps.validateCollaborator(refresh.sub);
      } catch (err) {
        return tokenError(
          reply,
          "invalid_grant",
          err instanceof Error ? err.message : "Colaborador sem acesso."
        );
      }

      return reply
        .header("Cache-Control", "no-store")
        .send(
          issueTokens({
            sub: collaborator.slackUserId,
            name: collaborator.name,
            email: collaborator.email,
            clientId: refresh.clientId,
          })
        );
    }

    return tokenError(reply, "unsupported_grant_type", "grant_type não suportado.");
  });
}

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { fastify } from "fastify";

process.env.PORTAL_SESSION_SECRET = "segredo-de-teste";
process.env.MCP_PUBLIC_URL = "https://ftatest.example.com";

import { mcpRoutes, type McpRouteDeps } from "../../src/mcp/mcpRoutes";
import { registerReadTools } from "../../src/mcp/tools/readTools";
import { PORTAL_COOKIE_NAME, signPortalSession } from "../../src/portal/auth";
import { consumeMcpReturnPath, MCP_RETURN_COOKIE } from "../../src/mcp/loginReturn";

const USER = "U_LARISSA";
const OTHER = "U_DOUGLAS";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function buildApp(overrides: Partial<McpRouteDeps> = {}) {
  const blocked = new Set<string>();

  const deps: McpRouteDeps = {
    validateCollaborator: async slackUserId => {
      if (blocked.has(slackUserId)) throw new Error("Colaborador sem acesso ao FTA.");
      return { slackUserId, name: "Larissa", email: "larissa@kiwify.com.br" };
    },
    audit: async () => undefined,
    isCollaboratorBlocked: async id => blocked.has(id),
    registerTools: (server, user) =>
      registerReadTools(server, user, {
        getDashboardData: (async () => ({
          pendingTasks: 1,
          todayTasks: 1,
          turboTasks: 0,
          completedTodayTasks: 0,
          upcomingTasks: [],
          completedToday: [],
          userName: "Larissa",
        })) as any,
        getDashboardTaskList: (async (id: string, filter: string) =>
          id === USER && filter === "pending"
            ? [
                {
                  id: "task-1",
                  title: "Conciliar Celcoin",
                  status: "pending",
                  term: new Date("2026-12-18T03:00:00.000Z"),
                  deadlineTime: "17:00",
                  urgency: "asap",
                  taskType: "normal",
                  recurrence: "none",
                  responsible: USER,
                  delegation: OTHER,
                },
              ]
            : []) as any,
        getDelegatedTaskList: (async () => []) as any,
        getTaskDetails: (async () => {
          throw new Error("não deveria ser chamado sem acesso");
        }) as any,
        canAccessTask: async () => false,
        resolveNames: async ids =>
          Object.fromEntries(ids.map(id => [id, id === USER ? "Larissa" : "Douglas"])),
        baseUrl: "https://ftatest.example.com",
      }),
    ...overrides,
  };

  const app = fastify();
  app.register(async scoped => {
    await mcpRoutes(scoped, deps);
  });

  return { app, blocked };
}

function portalCookie() {
  const token = signPortalSession({
    slackUserId: USER,
    name: "Larissa",
    email: "larissa@kiwify.com.br",
    picture: "",
  });
  return `${PORTAL_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function registerClient(app: ReturnType<typeof buildApp>["app"]) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp/oauth/register",
    payload: { redirect_uris: [REDIRECT], client_name: "Claude" },
  });
  assert.equal(res.statusCode, 201);
  return res.json().client_id as string;
}

async function getAuthCode(app: ReturnType<typeof buildApp>["app"], clientId: string, challenge: string) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "estado-123",
  });

  const consent = await app.inject({
    method: "GET",
    url: `/mcp/oauth/authorize?${query}`,
    headers: { cookie: portalCookie() },
  });

  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, /Autorizar acesso ao FTA/);

  const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)?.[1];
  assert.ok(csrf);

  const form = new URLSearchParams(query);
  form.set("csrf", csrf!);
  form.set("decision", "allow");

  const approved = await app.inject({
    method: "POST",
    url: "/mcp/oauth/authorize",
    headers: {
      cookie: portalCookie(),
      "content-type": "application/x-www-form-urlencoded",
    },
    payload: form.toString(),
  });

  assert.equal(approved.statusCode, 302);
  const location = new URL(approved.headers.location as string);
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("state"), "estado-123");

  return location.searchParams.get("code")!;
}

async function exchange(app: ReturnType<typeof buildApp>["app"], form: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: "/mcp/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(form).toString(),
  });
}

async function mcpCall(app: ReturnType<typeof buildApp>["app"], token: string, body: unknown) {
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    payload: body as any,
  });
}

test("metadados OAuth apontam para o endereço público", async () => {
  const { app } = buildApp();

  const res = await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().token_endpoint, "https://ftatest.example.com/mcp/oauth/token");

  const pr = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" });
  assert.equal(pr.json().resource, "https://ftatest.example.com/mcp");
});

test("/mcp sem token responde 401 com o endereço dos metadados", async () => {
  const { app } = buildApp();

  const res = await app.inject({ method: "POST", url: "/mcp", payload: {} });
  assert.equal(res.statusCode, 401);
  assert.match(
    String(res.headers["www-authenticate"]),
    /resource_metadata="https:\/\/ftatest\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/
  );
});

test("registro recusa endereço de retorno desconhecido", async () => {
  const { app } = buildApp();

  const res = await app.inject({
    method: "POST",
    url: "/mcp/oauth/register",
    payload: { redirect_uris: ["https://site-malicioso.com/callback"] },
  });

  assert.equal(res.statusCode, 400);
});

test("sem login no portal, a autorização manda para o Slack e guarda o retorno", async () => {
  const { app } = buildApp();
  const clientId = await registerClient(app);
  const { challenge } = pkcePair();

  const res = await app.inject({
    method: "GET",
    url: `/mcp/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })}`,
  });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /href="\/auth\/slack"/);
  assert.match(String(res.headers["set-cookie"]), new RegExp(`^${MCP_RETURN_COOKIE}=%2Fmcp%2Foauth%2Fauthorize`));
});

test("fluxo completo: autoriza, troca código, lista tarefas e renova token", async () => {
  const { app, blocked } = buildApp();
  const clientId = await registerClient(app);
  const { verifier, challenge } = pkcePair();
  const code = await getAuthCode(app, clientId, challenge);

  const wrong = await exchange(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: pkcePair().verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
  });
  assert.equal(wrong.statusCode, 400);

  const ok = await exchange(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
  });
  assert.equal(ok.statusCode, 200);
  const tokens = ok.json();
  assert.equal(tokens.token_type, "Bearer");

  const reused = await exchange(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
  });
  assert.equal(reused.statusCode, 400, "código não pode ser usado duas vezes");

  const init = await mcpCall(app, tokens.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "teste", version: "1.0" },
    },
  });
  assert.equal(init.statusCode, 200);
  assert.equal(init.json().result.serverInfo.name, "fta-kiwify");

  const list = await mcpCall(app, tokens.access_token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  const names = list.json().result.tools.map((t: any) => t.name).sort();
  assert.deepEqual(names, [
    "fta_listar_minhas_tarefas",
    "fta_listar_tarefas_delegadas",
    "fta_meu_painel",
    "fta_quem_sou_eu",
    "fta_ver_tarefa",
  ]);
  assert.ok(list.json().result.tools.every((t: any) => t.annotations?.readOnlyHint === true));

  const call = await mcpCall(app, tokens.access_token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "fta_listar_minhas_tarefas", arguments: { filtro: "pendentes" } },
  });
  const payload = JSON.parse(call.json().result.content[0].text);
  assert.equal(payload.total, 1);
  assert.equal(payload.tarefas[0].prazo, "2026-12-18");
  assert.equal(payload.tarefas[0].delegada_por, "Douglas");
  assert.equal(payload.tarefas[0].link, "https://ftatest.example.com/portal/tasks/task-1");

  const denied = await mcpCall(app, tokens.access_token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "fta_ver_tarefa", arguments: { tarefa_id: "task-privada" } },
  });
  assert.equal(denied.json().result.isError, true);

  const refreshed = await exchange(app, {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: clientId,
  });
  assert.equal(refreshed.statusCode, 200);

  blocked.add(USER);

  const afterBlock = await mcpCall(app, tokens.access_token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/list",
    params: {},
  });
  assert.equal(afterBlock.statusCode, 401, "colaborador desativado perde o acesso");

  const refreshBlocked = await exchange(app, {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: clientId,
  });
  assert.equal(refreshBlocked.statusCode, 400);
});

test("negar na tela de autorização devolve access_denied", async () => {
  const { app } = buildApp();
  const clientId = await registerClient(app);
  const { challenge } = pkcePair();

  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
  });

  const consent = await app.inject({
    method: "GET",
    url: `/mcp/oauth/authorize?${query}`,
    headers: { cookie: portalCookie() },
  });
  const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)![1];

  const form = new URLSearchParams(query);
  form.set("csrf", csrf);
  form.set("decision", "deny");

  const res = await app.inject({
    method: "POST",
    url: "/mcp/oauth/authorize",
    headers: { cookie: portalCookie(), "content-type": "application/x-www-form-urlencoded" },
    payload: form.toString(),
  });

  assert.equal(res.statusCode, 302);
  assert.equal(new URL(res.headers.location as string).searchParams.get("error"), "access_denied");
});

test("login do portal sem cookie do MCP continua indo para /portal", async () => {
  const app = fastify();

  app.get("/callback", async (request, reply) => {
    const back = consumeMcpReturnPath(request, reply);
    return reply.redirect(back ?? "/portal");
  });

  const normal = await app.inject({ method: "GET", url: "/callback" });
  assert.equal(normal.headers.location, "/portal");

  const fromMcp = await app.inject({
    method: "GET",
    url: "/callback",
    headers: { cookie: `${MCP_RETURN_COOKIE}=${encodeURIComponent("/mcp/oauth/authorize?client_id=x")}` },
  });
  assert.equal(fromMcp.headers.location, "/mcp/oauth/authorize?client_id=x");

  const evil = await app.inject({
    method: "GET",
    url: "/callback",
    headers: { cookie: `${MCP_RETURN_COOKIE}=${encodeURIComponent("https://site-malicioso.com")}` },
  });
  assert.equal(evil.headers.location, "/portal");
});

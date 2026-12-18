import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerWriteTools, type WriteToolDeps } from "../../src/mcp/tools/writeTools";

const LARISSA = "U07QQ71QGKH";
const MICHELE = "U081H3HHDQS";
const DOUGLAS = "U0DOUGLAS1";

function tomorrowIso() {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

beforeEach(() => {
  process.env.MCP_WRITE_MODE = "restricted";
  process.env.MCP_WRITE_ALLOWED_SLACK_IDS = `${LARISSA},${MICHELE}`;
});

async function setup(overrides: Partial<WriteToolDeps> = {}) {
  const calls: Record<string, unknown[]> = {
    createTask: [],
    completeTask: [],
    rescheduleTask: [],
    cancelTask: [],
    audit: [],
  };

  const tasks: Record<string, any> = {
    "t-ok": {
      id: "t-ok",
      title: "Conciliar Celcoin",
      status: "pending",
      taskType: "normal",
      term: new Date("2026-12-18T03:00:00.000Z"),
      deadlineTime: null,
      responsible: MICHELE,
      delegation: LARISSA,
      participants: [MICHELE, LARISSA],
    },
    "t-douglas": {
      id: "t-douglas",
      title: "Tarefa do Douglas",
      status: "pending",
      taskType: "normal",
      term: null,
      deadlineTime: null,
      responsible: DOUGLAS,
      delegation: LARISSA,
      participants: [DOUGLAS, LARISSA],
    },
    "t-michele-delegou": {
      id: "t-michele-delegou",
      title: "Delegada pela Michele",
      status: "pending",
      taskType: "normal",
      term: null,
      deadlineTime: null,
      responsible: LARISSA,
      delegation: MICHELE,
      participants: [LARISSA, MICHELE],
    },
  };

  const deps: WriteToolDeps = {
    baseUrl: "https://ftatest.example.com",
    searchCollaborators: async q =>
      /michele/i.test(q)
        ? [{ slackUserId: MICHELE, nome: "Michele Montor", email: "michele.montor@kiwify.com.br", cargo: null }]
        : [],
    resolveNames: async ids =>
      Object.fromEntries(ids.map(id => [id, id === LARISSA ? "Larissa" : id === MICHELE ? "Michele" : "Douglas"])),
    getTask: async id => tasks[id] ?? null,
    createTask: async input => {
      calls.createTask.push(input);
      return { taskId: "novo-1", title: input.title };
    },
    completeTask: async args => {
      calls.completeTask.push(args);
      return { completed: [args.taskId], nextCreated: [] };
    },
    rescheduleTask: async args => {
      calls.rescheduleTask.push(args);
      return args;
    },
    cancelTask: async args => {
      calls.cancelTask.push(args);
      return args;
    },
    audit: async (action, metadata) => {
      calls.audit.push({ action, metadata });
    },
    ...overrides,
  };

  const server = new McpServer({ name: "t", version: "1" });
  registerWriteTools(server, { slackUserId: LARISSA, name: "Larissa", email: null }, deps);

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);

  const call = async (name: string, args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name, arguments: args });
    const raw = res.content?.[0]?.text ?? "";
    let json: any = null;
    try {
      json = JSON.parse(raw);
    } catch {
      // texto simples
    }
    return { isError: !!res.isError, raw, json };
  };

  return { call, calls };
}

test("buscar colaborador devolve o ID do Slack", async () => {
  const { call } = await setup();
  const res = await call("fta_buscar_colaborador", { nome: "michele" });
  assert.equal(res.json.encontrados[0].slackUserId, MICHELE);
});

test("criar tarefa: sem confirmar só mostra o resumo", async () => {
  const { call, calls } = await setup();
  const res = await call("fta_criar_tarefa", {
    titulo: "Teste MCP",
    responsavel_id: MICHELE,
    prazo: tomorrowIso(),
    urgencia: "asap",
  });

  assert.equal(res.isError, false);
  assert.equal(res.json.status, "AGUARDANDO_CONFIRMACAO");
  assert.equal(res.json.resumo.responsavel, "Michele");
  assert.equal(calls.createTask.length, 0, "nada pode ser criado antes de confirmar");
});

test("criar tarefa: com confirmar cria, como delegada por quem pediu", async () => {
  const { call, calls } = await setup();
  const res = await call("fta_criar_tarefa", {
    titulo: "Teste MCP",
    responsavel_id: MICHELE,
    prazo: tomorrowIso(),
    confirmar: true,
  });

  assert.equal(res.json.status, "CRIADA");
  assert.equal(res.json.link, "https://ftatest.example.com/portal/tasks/novo-1");
  assert.equal((calls.createTask[0] as any).actorSlackId, LARISSA);
  assert.equal((calls.createTask[0] as any).responsible, MICHELE);
  assert.equal((calls.audit[0] as any).action, "MCP_TASK_CREATED");
});

test("modo de teste bloqueia qualquer pessoa fora da lista", async () => {
  const { call, calls } = await setup();

  const asResponsible = await call("fta_criar_tarefa", {
    titulo: "Não pode",
    responsavel_id: DOUGLAS,
    prazo: tomorrowIso(),
    confirmar: true,
  });
  assert.equal(asResponsible.isError, true);

  const asCopy = await call("fta_criar_tarefa", {
    titulo: "Não pode",
    responsavel_id: MICHELE,
    copias_ids: [DOUGLAS],
    prazo: tomorrowIso(),
    confirmar: true,
  });
  assert.equal(asCopy.isError, true);

  const existing = await call("fta_concluir_tarefa", { tarefa_id: "t-douglas", confirmar: true });
  assert.equal(existing.isError, true);

  assert.equal(calls.createTask.length, 0);
  assert.equal(calls.completeTask.length, 0);
});

test("escrita desligada quando MCP_WRITE_MODE não está configurado", async () => {
  delete process.env.MCP_WRITE_MODE;
  const { call, calls } = await setup();

  const res = await call("fta_criar_tarefa", {
    titulo: "x",
    responsavel_id: LARISSA,
    prazo: tomorrowIso(),
    confirmar: true,
  });

  assert.equal(res.isError, true);
  assert.equal(calls.createTask.length, 0);
});

test("não cria tarefa com data passada nem tarefa normal sem prazo", async () => {
  const { call } = await setup();

  const past = await call("fta_criar_tarefa", {
    titulo: "x",
    responsavel_id: LARISSA,
    prazo: "2020-01-01",
  });
  assert.equal(past.isError, true);

  const noTerm = await call("fta_criar_tarefa", { titulo: "x", responsavel_id: LARISSA });
  assert.equal(noTerm.isError, true);

  const aor = await call("fta_criar_tarefa", { titulo: "x", responsavel_id: LARISSA, tipo: "aor" });
  assert.equal(aor.json.status, "AGUARDANDO_CONFIRMACAO");
});

test("concluir e reprogramar: resumo primeiro, depois executa", async () => {
  const { call, calls } = await setup();

  const prev = await call("fta_reprogramar_tarefa", { tarefa_id: "t-ok", nova_data: tomorrowIso() });
  assert.equal(prev.json.status, "AGUARDANDO_CONFIRMACAO");
  assert.equal(prev.json.resumo.prazo_atual, "2026-12-18");
  assert.equal(calls.rescheduleTask.length, 0);

  const done = await call("fta_reprogramar_tarefa", {
    tarefa_id: "t-ok",
    nova_data: tomorrowIso(),
    horario: "10:00",
    confirmar: true,
  });
  assert.equal(done.json.status, "REPROGRAMADA");
  assert.equal((calls.rescheduleTask[0] as any).newTime, "10:00");

  const completed = await call("fta_concluir_tarefa", { tarefa_id: "t-ok", confirmar: true });
  assert.equal(completed.json.status, "CONCLUIDA");
});

test("cancelar: só quem delegou", async () => {
  const { call, calls } = await setup();

  const notDelegator = await call("fta_cancelar_tarefa", { tarefa_id: "t-michele-delegou", confirmar: true });
  assert.equal(notDelegator.isError, true);

  const ok = await call("fta_cancelar_tarefa", { tarefa_id: "t-ok", confirmar: true });
  assert.equal(ok.json.status, "CANCELADA");
  assert.equal(calls.cancelTask.length, 1);
});

test("tarefa inexistente ou de outras pessoas não é alterada", async () => {
  const { call } = await setup();

  const missing = await call("fta_concluir_tarefa", { tarefa_id: "nao-existe" });
  assert.equal(missing.isError, true);
});

test("reprogramar para data passada é barrado já no resumo", async () => {
  const { call, calls } = await setup();
  const res = await call("fta_reprogramar_tarefa", { tarefa_id: "t-ok", nova_data: "2020-01-01" });
  assert.equal(res.isError, true);
  assert.match(res.raw, /data passada/);
  assert.equal(calls.rescheduleTask.length, 0);
});

test("modo users: quem já usa o FTA cria para qualquer pessoa; quem nunca usou é bloqueado", async () => {
  process.env.MCP_WRITE_MODE = "users";

  const usa = await setup({ isFtaUser: async id => id === LARISSA });
  const ok = await usa.call("fta_criar_tarefa", {
    titulo: "Para o Douglas",
    responsavel_id: DOUGLAS,
    prazo: tomorrowIso(),
    confirmar: true,
  });
  assert.equal(ok.isError, false, ok.raw);
  assert.equal(usa.calls.createTask.length, 1);

  const resched = await usa.call("fta_reprogramar_tarefa", { tarefa_id: "t-douglas", nova_data: tomorrowIso(), confirmar: true });
  assert.equal(resched.isError, false, resched.raw);

  const novo = await setup({ isFtaUser: async () => false });
  const blocked = await novo.call("fta_criar_tarefa", {
    titulo: "x",
    responsavel_id: MICHELE,
    prazo: tomorrowIso(),
    confirmar: true,
  });
  assert.equal(blocked.isError, true);
  assert.match(blocked.raw, /já usa o FTA/);
  assert.equal(novo.calls.createTask.length, 0);
});

test("abrir thread: resumo, depois abre com a mensagem; quem não participa não abre", async () => {
  const opened: any[] = [];
  const { call } = await setup({
    openThread: async args => { opened.push(args); return { link: "https://slack/thread" }; },
  });

  const prev = await call("fta_abrir_thread", { tarefa_id: "t-ok", mensagem: "Mi, pode olhar?" });
  assert.equal(prev.json.status, "AGUARDANDO_CONFIRMACAO");
  assert.equal(opened.length, 0);

  const done = await call("fta_abrir_thread", { tarefa_id: "t-ok", mensagem: "Mi, pode olhar?", confirmar: true });
  assert.equal(done.json.status, "THREAD_ABERTA");
  assert.equal(opened[0].message, "Mi, pode olhar?");
  assert.equal(opened[0].actorSlackId, LARISSA);

  const other = await setup({
    openThread: async () => ({ link: null }),
    getTask: async () => ({ id: "x", title: "x", status: "pending", taskType: "normal", term: null, deadlineTime: null,
      responsible: MICHELE, delegation: MICHELE, participants: [MICHELE] }),
  });
  const denied = await other.call("fta_abrir_thread", { tarefa_id: "x", confirmar: true });
  assert.equal(denied.isError, true);
});

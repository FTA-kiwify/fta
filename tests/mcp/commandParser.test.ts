import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommand, extractDate } from "../../src/mcp/slackBot/commandParser";

const BOT = "UBOT0001";
const ME = "U07QQ71QGKH";
const MI = "U081H3HHDQS";
const DG = "U073LJ2QH7B";
const TODAY = "2026-12-18"; // sexta-feira
const p = (t: string) => parseCommand(t, { botUserId: BOT, authorId: ME, todayIso: TODAY });

test("criar com pessoa, prazo em dia da semana e urgência", () => {
  const c = p(`<@${BOT}> criar <@${MI}> revisar extrato FIDC até segunda asap`) as any;
  assert.equal(c.kind, "create");
  assert.equal(c.responsible, MI);
  assert.equal(c.title, "Revisar extrato FIDC");
  assert.equal(c.term, "2026-12-21");
  assert.equal(c.urgency, "asap");
});

test("cria uma atividade para a pessoa (jeito natural)", () => {
  const c = p(`<@${BOT}> cria uma atividade para <@${MI}> conciliar Celcoin amanhã às 15h`) as any;
  assert.equal(c.responsible, MI);
  assert.equal(c.title, "Conciliar Celcoin");
  assert.equal(c.term, "2026-12-19");
  assert.equal(c.time, "15:00");
});

test("pra mim, data dd/mm, recorrência e privada", () => {
  const c = p(`<@${BOT}> criar pra mim atualizar fluxo de caixa 05/01 mensal privada`) as any;
  assert.equal(c.responsible, ME);
  assert.equal(c.term, "2027-01-05", "data já passada no ano vira o próximo ano");
  assert.equal(c.recurrence, "monthly");
  assert.equal(c.private, true);
  assert.equal(c.title, "Atualizar fluxo de caixa");
});

test("backup e cópias não viram responsável", () => {
  const c = p(`<@${BOT}> criar <@${MI}> fechar conciliação até 22/12 backup <@${ME}> cc <@${DG}>`) as any;
  assert.equal(c.responsible, MI);
  assert.equal(c.backup, ME);
  assert.deepEqual(c.copies, [DG]);
  assert.equal(c.title, "Fechar conciliação");
  assert.equal(c.term, "2026-12-22");
});

test("AOR não tem prazo", () => {
  const c = p(`<@${BOT}> criar aor <@${MI}> acompanhar devoluções TED`) as any;
  assert.equal(c.aor, true);
  assert.equal(c.term, null);
  assert.equal(c.title, "Acompanhar devoluções TED");
});

test("sem título usa vazio (o handler usa a mensagem da thread)", () => {
  const c = p(`<@${BOT}> cria pra <@${MI}> até amanhã`) as any;
  assert.equal(c.responsible, MI);
  assert.equal(c.title, "");
  assert.equal(c.term, "2026-12-19");
});

test("ações na thread da tarefa", () => {
  assert.equal(p(`<@${BOT}> concluir`).kind, "complete");
  assert.equal(p(`<@${BOT}> cancelar`).kind, "cancel");
  const r = p(`<@${BOT}> reprogramar para sexta 10h`) as any;
  assert.equal(r.kind, "reschedule");
  assert.equal(r.term, "2026-12-25");
  assert.equal(r.time, "10:00");
  assert.equal(p(`<@${BOT}> ajuda`).kind, "help");
  assert.equal(p(`<@${BOT}>`).kind, "help");
});

test("datas relativas e 'dia N'", () => {
  assert.equal(extractDate("hoje", TODAY)?.value, "2026-12-18");
  assert.equal(extractDate("depois de amanhã", TODAY)?.value, "2026-12-20");
  assert.equal(extractDate("até sexta-feira", TODAY)?.value, "2026-12-25", "mesmo dia da semana = próxima semana");
  assert.equal(extractDate("dia 5", TODAY)?.value, "2027-01-05");
  assert.equal(extractDate("dia 30", TODAY)?.value, "2026-12-30");
});

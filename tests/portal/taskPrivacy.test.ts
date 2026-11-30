import { test } from "node:test";
import assert from "node:assert/strict";
import { canAccessTask } from "../../src/services/portal/portalAccessService";

function checkAccess(
  viewer: string,
  isPrivate = true,
  sameDepartment = false,
  exists = true
) {
  const store = {
    findUnique: async () => exists ? {
      responsible: "U_RESP",
      delegation: "U_DELEG",
      calendarPrivate: isPrivate,
      carbonCopies: [
        { slackUserId: "U_COPY" }
      ],
    } : null,
  } as unknown as NonNullable<
    Parameters<typeof canAccessTask>[2]
  >;

  return canAccessTask(
    viewer,
    "TASK_TEST",
    store,
    async () => sameDepartment
  );
}

test("Privada: responsavel autorizado", async () => {
  assert.equal(await checkAccess("U_RESP"), true);
});

test("Privada: delegador autorizado", async () => {
  assert.equal(await checkAccess("U_DELEG"), true);
});

test("Privada: copia autorizada", async () => {
  assert.equal(await checkAccess("U_COPY"), true);
});

test("Privada: colega do departamento bloqueado", async () => {
  assert.equal(await checkAccess("U_COLEGA", true, true), false);
});

test("Privada: terceiro bloqueado", async () => {
  assert.equal(await checkAccess("U_EXTERNO"), false);
});

test("Normal: responsavel autorizado", async () => {
  assert.equal(await checkAccess("U_RESP", false), true);
});

test("Normal: colega do departamento autorizado", async () => {
  assert.equal(await checkAccess("U_COLEGA", false, true), true);
});

test("Normal: terceiro bloqueado", async () => {
  assert.equal(await checkAccess("U_EXTERNO", false), false);
});

test("Tarefa inexistente: acesso bloqueado", async () => {
  assert.equal(
    await checkAccess("U_RESP", true, true, false),
    false
  );
});

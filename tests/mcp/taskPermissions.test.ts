import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getTaskPermissions,
  type TaskPermissionContext,
} from "../../src/services/permissions/taskPermissions";

const task: TaskPermissionContext = {
  responsible: "RESPONSAVEL",
  delegation: "DELEGADOR",
  carbonCopies: [{ slackUserId: "COPIA" }],
  backupResponsible: "BACKUP",
  backupActive: false,
  backupOriginalResponsible: null,
  calendarPrivate: false,
  status: "pending",
  taskType: "normal",
};

test("Responsavel pode visualizar, editar e concluir", () => {
  const p = getTaskPermissions(task, "RESPONSAVEL");
  assert.equal(p.canView, true);
  assert.equal(p.canEdit, true);
  assert.equal(p.canComplete, true);
  assert.equal(p.canReschedule, true);
  assert.equal(p.canCancel, false);
});

test("Delegador pode editar, concluir e cancelar", () => {
  const p = getTaskPermissions(task, "DELEGADOR");
  assert.equal(p.canView, true);
  assert.equal(p.canEdit, true);
  assert.equal(p.canComplete, true);
  assert.equal(p.canReschedule, true);
  assert.equal(p.canCancel, true);
});

test("Copia pode visualizar e editar", () => {
  const p = getTaskPermissions(task, "COPIA");
  assert.equal(p.canView, true);
  assert.equal(p.canEdit, true);
  assert.equal(p.canComplete, false);
  assert.equal(p.canReschedule, false);
  assert.equal(p.canCancel, false);
});

test("Terceiro nao possui acesso", () => {
  const p = getTaskPermissions(task, "TERCEIRO");
  assert.equal(p.canView, false);
  assert.equal(p.canEdit, false);
  assert.equal(p.canComplete, false);
  assert.equal(p.canReschedule, false);
  assert.equal(p.canCancel, false);
});

test("Backup passivo nao recebe acesso automatico", () => {
  const p = getTaskPermissions(task, "BACKUP");
  assert.equal(p.roles.isPassiveBackup, true);
  assert.equal(p.canView, false);
  assert.equal(p.canEdit, false);
  assert.equal(p.canComplete, false);
});

test("Backup ativo assume permissoes do responsavel", () => {
  const activeTask = {
    ...task,
    responsible: "BACKUP",
    backupActive: true,
    backupOriginalResponsible: "RESPONSAVEL",
  };

  const p = getTaskPermissions(activeTask, "BACKUP");
  assert.equal(p.roles.isActiveBackup, true);
  assert.equal(p.canView, true);
  assert.equal(p.canEdit, true);
  assert.equal(p.canComplete, true);
});

test("Titular original sem outro vinculo nao edita durante backup", () => {
  const activeTask = {
    ...task,
    responsible: "BACKUP",
    backupActive: true,
    backupOriginalResponsible: "RESPONSAVEL",
  };

  const p = getTaskPermissions(activeTask, "RESPONSAVEL");
  assert.equal(p.roles.isOriginalResponsible, true);
  assert.equal(p.canEdit, false);
});

test("Tarefa concluida ou cancelada nao pode ser alterada", () => {
  for (const status of ["done", "cancelled"]) {
    for (const actor of ["RESPONSAVEL", "DELEGADOR", "COPIA"]) {
      const p = getTaskPermissions({ ...task, status }, actor);
      assert.equal(p.canView, true);
      assert.equal(p.canEdit, false);
      assert.equal(p.canComplete, false);
      assert.equal(p.canReschedule, false);
      assert.equal(p.canCancel, false);
    }
  }
});

test("Terceiro nao acessa tarefa privada", () => {
  const p = getTaskPermissions(
    { ...task, calendarPrivate: true },
    "TERCEIRO"
  );
  assert.equal(p.canView, false);
  assert.equal(p.canEdit, false);
});

test("Identidade vazia nao recebe permissoes", () => {
  const p = getTaskPermissions(task, "");
  assert.equal(p.canView, false);
  assert.equal(p.canEdit, false);
  assert.equal(p.canComplete, false);
});

test("Tarefa on demand nao usa conclusao normal", () => {
  const p = getTaskPermissions(
    { ...task, taskType: "on_demand" },
    "RESPONSAVEL"
  );
  assert.equal(p.canComplete, false);
});

export type TaskPermissionContext = {
  responsible: string;
  delegation: string | null;
  carbonCopies: { slackUserId: string }[];
  backupResponsible: string | null;
  backupActive: boolean;
  backupOriginalResponsible: string | null;
  calendarPrivate: boolean;
  status: string;
  taskType: "normal" | "on_demand";
};

export function getTaskPermissions(
  task: TaskPermissionContext,
  actorSlackId: string
) {
  const validActor = Boolean(actorSlackId?.trim());

  const isResponsible =
    validActor && task.responsible === actorSlackId;

  const isDelegator =
    validActor && task.delegation === actorSlackId;

  const isCarbonCopy =
    validActor && task.carbonCopies.some(
      cc => cc.slackUserId === actorSlackId
    );

  const isActiveBackup =
    isResponsible && task.backupActive;

  const isPassiveBackup =
    validActor &&
    task.backupResponsible === actorSlackId &&
    !isActiveBackup;

  const isOriginalResponsible =
    validActor &&
    task.backupActive &&
    task.backupOriginalResponsible === actorSlackId;

  const isInvolved =
    isResponsible || isDelegator || isCarbonCopy;

  const isClosed =
    task.status === "done" ||
    task.status === "cancelled";

  return {
    roles: {
      isResponsible,
      isDelegator,
      isCarbonCopy,
      isActiveBackup,
      isPassiveBackup,
      isOriginalResponsible,
    },

    canView: isInvolved,

    canEdit: isInvolved && !isClosed,

    canComplete:
      !isClosed &&
      task.taskType === "normal" &&
      (isResponsible || isDelegator),

    canReschedule:
      !isClosed &&
      (isResponsible || isDelegator),

    canCancel:
      !isClosed && isDelegator,
  };
}

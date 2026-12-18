// src/mcp/writeGate.ts
//
// Trava das ações de escrita do MCP (criar, concluir, reprogramar, cancelar).
//
// MCP_WRITE_MODE:
//   - (vazio) ou "off": escrita desligada. As ferramentas nem aparecem.
//   - "restricted": só funciona quando TODAS as pessoas envolvidas
//     (quem pede, responsável, quem delegou, backup e cópias) estão em
//     MCP_WRITE_ALLOWED_SLACK_IDS (IDs do Slack separados por vírgula).
//   - "users": liberado para quem já é responsável ou já delegou alguma
//     tarefa no FTA (quem nunca usou o FTA não consegue escrever).
//   - "on": liberado para todos (respeitando as permissões normais).
//
// Assim, quando o código for para a produção, nada muda até alguém
// configurar essas variáveis de propósito.

export type WriteMode = "off" | "restricted" | "users" | "on";

export function getWriteMode(): WriteMode {
  const raw = (process.env.MCP_WRITE_MODE || "off").trim().toLowerCase();
  return raw === "on" || raw === "restricted" || raw === "users" ? raw : "off";
}

export function getAllowedWriters() {
  return new Set(
    (process.env.MCP_WRITE_ALLOWED_SLACK_IDS || "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean)
  );
}

export class WriteGateError extends Error {}

export async function assertWriteAllowed(
  people: Array<string | null | undefined>,
  opts: { requester?: string; isFtaUser?: (slackId: string) => Promise<boolean> } = {}
) {
  const mode = getWriteMode();

  if (mode === "off") {
    throw new WriteGateError("As ações de escrita do FTA pelo Claude estão desligadas.");
  }

  if (mode === "on") {
    return;
  }

  if (mode === "users") {
    const ok = !!opts.requester && !!opts.isFtaUser && (await opts.isFtaUser(opts.requester));
    if (!ok) {
      throw new WriteGateError(
        "Criar ou alterar tarefas pelo Claude é liberado para quem já usa o FTA " +
          "(tem ou delegou alguma tarefa). Crie sua primeira tarefa pelo Slack ou pelo portal."
      );
    }
    return;
  }

  const allowed = getAllowedWriters();
  const blocked = Array.from(
    new Set(people.filter((p): p is string => !!p && !allowed.has(p)))
  );

  if (blocked.length) {
    throw new WriteGateError(
      "Modo de teste: por enquanto só é possível criar ou alterar tarefas " +
        "que envolvam apenas as pessoas liberadas para o teste."
    );
  }
}

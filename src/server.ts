// src/server.ts
import { fastify } from "fastify";
import { slackRoutes } from "./routes/slackRoutes";
import { startCrons } from "./jobs/startCrons";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import { googleOAuthRoutes } from "./routes/googleOAuthRoutes";
import { googleCalendarTestRoutes } from "./routes/googleCalendarTestRoutes";
import { requireAdmin } from "./admin/auth";
import { startPruneDoneTasksCron } from "./jobs/pruneDoneTasksCron";
import { adminRoutes } from "./routes/admin";
import { portalRoutes } from "./routes/portal";
import { slackOAuthRoutes } from "./routes/slackOAuthRoutes";
import { mcpRoutes } from "./mcp/mcpRoutes";

async function main() {
  const app = fastify({ logger: { level: "info" } });

  app.register(multipart, {
    limits: {
      fileSize: 10 * 1024 * 1024,
      files: 1,
    },
  });

  app.register(slackRoutes);
  app.register(slackOAuthRoutes);
  app.register(portalRoutes);
  app.register(adminRoutes);

  // MCP (conector do Claude). Rotas novas e isoladas: /mcp, /mcp/oauth/* e /.well-known/*
  app.register(async (mcpApp) => {
    await mcpRoutes(mcpApp);
  });
  

  // Conexão do Google Calendar: só administradores (login do /admin).
  // Antes qualquer pessoa podia trocar a conta Google usada pela agenda.
  app.register(
    async (googleApp) => {
      googleApp.addHook("preHandler", requireAdmin);
      await googleApp.register(googleOAuthRoutes);
      await googleApp.register(googleCalendarTestRoutes);
    },
    { prefix: "/google" }
  );


  // ✅ DEBUG rápido: se aparecer undefined aqui, achamos o culpado
  console.log("[register] googleOAuthRoutes:", typeof googleOAuthRoutes);
  console.log("[register] googleCalendarTestRoutes:", typeof googleCalendarTestRoutes);

  app.register(fastifyStatic, {
    root: path.join(process.cwd(), "src", "public"),
    prefix: "/public/",
  });


  const port = Number(process.env.PORT ?? 3030);
  startCrons();

  await app.listen({ port, host: "0.0.0.0" });
  console.log(`HTTP server running on ${port}`);
}
const isDev = process.env.NODE_ENV !== "production";
const runLocalCrons = process.env.RUN_LOCAL_CRONS === "true";

// ✅ Rodar automaticamente em dev (ou via flag)
if (isDev || runLocalCrons) {
  startPruneDoneTasksCron({
    // em dev recomendo rodar no boot pra você testar
    runOnBoot: true,

    cronExpr: "10 3 * * *",
    timezone: "America/Sao_Paulo",
    days: 7,
  });
}


main().catch((err) => {
  console.error(err);
  process.exit(1);
});

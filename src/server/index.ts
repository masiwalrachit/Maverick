import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { z } from "zod";
import { haltAll } from "./control.js";
import { confirmResume, dashboardState, requestResumeConfirmation } from "./db.js";
import { GoogleAuthService } from "./google-auth.js";
import { isAllowedOrigin, localSessionToken, sessionCookie, validateProtectedRequest } from "./session.js";
import { approveContract, startRun } from "./workflow.js";

const app = express();
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  );
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "maverick-inbox-operator", time: new Date().toISOString() });
});

app.get("/api/session", (req, res) => {
  if (!isAllowedOrigin(req.get("origin"))) return res.status(403).json({ error: "Untrusted origin" });
  res.setHeader("Set-Cookie", sessionCookie());
  return res.json({ csrfToken: localSessionToken });
});

app.get("/api/google/oauth/callback", async (req, res) => {
  const parsed = z.object({ code: z.string().min(1), state: z.string().min(20) }).safeParse(req.query);
  if (!parsed.success) return res.status(400).type("text").send("Invalid Google OAuth callback.");
  try {
    await new GoogleAuthService().exchangeCallback(parsed.data.code, parsed.data.state);
    return res
      .status(200)
      .type("html")
      .send("<!doctype html><title>Google connected</title><h1>Google connected safely</h1><p>You can close this tab and return to Maverick.</p>");
  } catch (error) {
    return res
      .status(400)
      .type("text")
      .send(error instanceof Error ? error.message : "Google OAuth failed");
  }
});

app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path === "/session") return next();
  if (
    !validateProtectedRequest({
      cookieHeader: req.get("cookie"),
      csrfHeader: req.get("x-maverick-csrf") ?? req.get("x-agentware-csrf"),
      origin: req.get("origin")
    })
  ) {
    return res.status(401).json({ error: "Valid local session and CSRF proof required" });
  }
  return next();
});

app.get("/api/state", (_req, res) => {
  res.json(dashboardState());
});

app.get("/api/google/status", (_req, res) => {
  try {
    return res.json(new GoogleAuthService().status());
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Unable to read Google status" });
  }
});

app.post("/api/google/oauth/start", (_req, res) => {
  try {
    return res.json({ authorizationUrl: new GoogleAuthService().createAuthorizationUrl() });
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Unable to start Google OAuth" });
  }
});

app.post("/api/runs", (req, res) => {
  const parsed = z.object({ scenario: z.enum(["reschedule", "autopilot", "hostile"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid scenario" });
  try {
    const runId = startRun(parsed.data.scenario);
    return res.status(202).json({ runId });
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Unable to start run" });
  }
});

app.post("/api/runs/:runId/approve", async (req, res) => {
  const parsed = z
    .object({ contractId: z.string().uuid(), contractHash: z.string().regex(/^[a-f0-9]{64}$/) })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid approval payload" });
  try {
    await approveContract({ runId: req.params.runId, ...parsed.data });
    return res.json({ ok: true });
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Approval failed" });
  }
});

app.post("/api/control/kill", (_req, res) => {
  haltAll("authenticated-user");
  res.json({ ok: true, halted: true });
});

app.post("/api/control/resume/request", (_req, res) => {
  try {
    const confirmationToken = requestResumeConfirmation("web-session");
    return res.json({ ok: true, confirmationToken });
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Unable to request resume" });
  }
});

app.post("/api/control/resume/confirm", (req, res) => {
  const parsed = z.object({ confirmationToken: z.string().regex(/^[a-f0-9]{32}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid resume confirmation" });
  if (!confirmResume("web-session", parsed.data.confirmationToken)) {
    return res.status(409).json({ error: "Resume confirmation expired or did not match" });
  }
  return res.json({ ok: true, halted: false });
});

const distPath = resolve("dist");
if (existsSync(distPath)) {
  app.use(express.static(distPath, { index: false }));
  app.get("*path", (_req, res) => res.sendFile(resolve(distPath, "index.html")));
}

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = error instanceof Error ? error.message : "Unexpected server error";
  res.status(500).json({ error: message });
});

app.listen(port, host, () => {
  console.log(`Maverick API listening on http://${host}:${port}`);
});

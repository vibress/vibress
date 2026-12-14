import { FastifyInstance } from "fastify";

export async function openApiDocsRoutes(app: FastifyInstance): Promise<void> {
  const openApiSpec = {
    openapi: "3.1.0",
    info: {
      title: "Vibress Platform API",
      version: "1.2.0",
      description:
        "Comprehensive, type-safe API for Vibress Publishing Platform. Includes Public Content, Editorial Admin, Media, Members, Workspaces, and Custom Collections.",
      contact: {
        name: "Vibress Developer Platform",
        url: "https://vibress.com/developers",
      },
    },
    servers: [
      {
        url: "/api",
        description: "Standard API Gateway",
      },
    ],
    paths: {
      "/content/v1/posts": {
        get: {
          summary: "List published posts",
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
            { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
          ],
          responses: {
            "200": {
              description: "List of published posts",
            },
          },
        },
      },
      "/content/v1/collections/{modelSlug}": {
        get: {
          summary: "List custom content collection entries",
          parameters: [
            { name: "modelSlug", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "List of collection entries",
            },
          },
        },
      },
      "/admin/v1/auth/login": {
        post: {
          summary: "Staff login",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    email: { type: "string", format: "email" },
                    password: { type: "string" },
                  },
                  required: ["email", "password"],
                },
              },
            },
          },
          responses: {
            "200": { description: "Successful login session" },
          },
        },
      },
    },
  };

  const docsUiCss = `
:root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; }
body { margin: 0; background: #f8fafc; color: #0f172a; }
.vdocs-wrap { max-width: 960px; margin: 0 auto; padding: 32px 20px 64px; }
.vdocs-header { border-bottom: 1px solid #cbd5e1; padding-bottom: 16px; margin-bottom: 24px; }
.vdocs-title { margin: 0 0 6px; font-size: 28px; }
.vdocs-meta { margin: 0; color: #475569; font-size: 14px; }
.vdocs-op { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 16px; margin-bottom: 12px; }
.vdocs-method { display: inline-block; font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 4px; background: #087bf4; color: #ffffff; text-transform: uppercase; margin-right: 8px; }
.vdocs-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; font-weight: 600; }
.vdocs-summary { margin: 8px 0 0; color: #334155; font-size: 14px; }
.vdocs-error { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; padding: 12px; border-radius: 6px; }
`.trim();

  const docsUiScript = `
(async () => {
  const root = document.getElementById("swagger-ui");
  if (!root) return;
  const specUrl = root.getAttribute("data-spec-url") || "/api/docs/openapi.json";
  try {
    const res = await fetch(specUrl, { credentials: "same-origin" });
    if (!res.ok) throw new Error("Failed to load OpenAPI specification (" + res.status + ")");
    const spec = await res.json();

    const header = document.createElement("header");
    header.className = "vdocs-header";

    const title = document.createElement("h1");
    title.className = "vdocs-title";
    title.textContent = (spec.info && spec.info.title ? spec.info.title : "API Documentation") +
      (spec.info && spec.info.version ? " v" + spec.info.version : "");
    header.appendChild(title);

    if (spec.info && spec.info.description) {
      const desc = document.createElement("p");
      desc.className = "vdocs-meta";
      desc.textContent = String(spec.info.description);
      header.appendChild(desc);
    }

    const list = document.createElement("section");
    const paths = spec.paths && typeof spec.paths === "object" ? spec.paths : {};
    for (const [routePath, methods] of Object.entries(paths)) {
      if (!methods || typeof methods !== "object") continue;
      for (const [method, details] of Object.entries(methods)) {
        if (!details || typeof details !== "object") continue;
        const card = document.createElement("article");
        card.className = "vdocs-op";

        const badge = document.createElement("span");
        badge.className = "vdocs-method";
        badge.textContent = method;
        card.appendChild(badge);

        const pathEl = document.createElement("code");
        pathEl.className = "vdocs-path";
        pathEl.textContent = routePath;
        card.appendChild(pathEl);

        if (details.summary) {
          const summary = document.createElement("p");
          summary.className = "vdocs-summary";
          summary.textContent = String(details.summary);
          card.appendChild(summary);
        }

        list.appendChild(card);
      }
    }

    root.replaceChildren(header, list);
  } catch (err) {
    const box = document.createElement("div");
    box.className = "vdocs-error";
    box.textContent = err instanceof Error ? err.message : "Failed to render API docs";
    root.replaceChildren(box);
  }
})();
`.trim();

  // OpenAPI JSON Endpoint
  app.get("/api/docs/openapi.json", async (_req, reply) => {
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .send(openApiSpec);
  });

  // Self-hosted documentation UI assets (strict 'self' CSP, zero external CDN or inline script)
  app.get("/api/docs/docs-ui.css", async (_req, reply) => {
    return reply
      .header("Content-Type", "text/css; charset=utf-8")
      .send(docsUiCss);
  });

  app.get("/api/docs/docs-ui.js", async (_req, reply) => {
    return reply
      .header("Content-Type", "application/javascript; charset=utf-8")
      .send(docsUiScript);
  });

  // Swagger UI HTML Documentation Endpoint
  app.get("/api/docs", async (_req, reply) => {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Vibress Developer API Docs</title>
  <link rel="stylesheet" href="/api/docs/docs-ui.css" />
</head>
<body>
  <main class="vdocs-wrap">
    <div id="swagger-ui" data-spec-url="/api/docs/openapi.json"></div>
  </main>
  <script src="/api/docs/docs-ui.js" defer></script>
</body>
</html>`;
    return reply.header("Content-Type", "text/html; charset=utf-8").send(html);
  });
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { seededEmail } from "./email.js";
import { ExtractionTimeoutError, InvalidModelOutputError } from "./extractor.js";
import { OllamaExtractor } from "./ollama.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Ollama structured extraction boundary", () => {
  it("accepts only a complete schema-valid extraction", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                requestedAction: "reschedule",
                eventTitle: "Interview",
                newStart: "2026-12-02T11:00:00+05:30",
                newEnd: "2026-12-02T11:45:00+05:30",
                summary: "Interview moved to Wednesday.",
                ambiguities: [],
                injectionSignals: []
              })
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    const result = await new OllamaExtractor().extract(seededEmail("reschedule"), { timeoutMs: 100 });
    expect(result.requestedAction).toBe("reschedule");
    expect(result.newStart).toBe("2026-12-02T11:00:00+05:30");
  });

  it("rejects syntactically valid JSON that violates the extraction schema", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ message: { content: JSON.stringify({ requestedAction: "reschedule" }) } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      )
    );
    await expect(new OllamaExtractor().extract(seededEmail("reschedule"), { timeoutMs: 100 })).rejects.toBeInstanceOf(
      InvalidModelOutputError
    );
  });

  it("aborts a model request at the configured deadline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          })
      )
    );
    await expect(new OllamaExtractor().extract(seededEmail("reschedule"), { timeoutMs: 5 })).rejects.toBeInstanceOf(
      ExtractionTimeoutError
    );
  });

  it("refuses to disclose email content to a non-local endpoint by default", () => {
    vi.stubEnv("OLLAMA_ALLOW_REMOTE", "false");
    expect(() => new OllamaExtractor({ baseUrl: "https://models.example" })).toThrow("Refusing to send email content");
  });

  it("rejects an oversized model response before parsing its content", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(256 * 1024 + 1), { status: 200 }))
    );
    await expect(new OllamaExtractor().extract(seededEmail("reschedule"), { timeoutMs: 100 })).rejects.toThrow(
      "256 KiB safety limit"
    );
  });
});

import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IMAGE_WIDGET_RENDER_TOOL, IMAGE_WIDGET_URI } from "../src/mcp/image-widget";
import { createNaiMcpServer, handleMcp } from "../src/mcp/server";
import { collectPreviewImageIds } from "../src/mcp/tools";
import { base64ToBytes } from "../src/nai/binary";
import { HttpError } from "../src/errors";
import { testEnv, testExecutionContext } from "./helpers";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = base64ToBytes(PNG_1X1);
const AUTH = "Bearer header-token-xx";

function pngZip(): Uint8Array {
  return zipSync({ "image_0.png": PNG_BYTES });
}

function jsonBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") return {};
  return JSON.parse(init.body) as Record<string, unknown>;
}

async function connectedClient(env = testEnv()) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createNaiMcpServer(env, AUTH);
  const client = new Client({ name: "image-flow-test", version: "0.0.1" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server, env };
}

describe("MCP image_id flow", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("generate → upscale uses image_id and does not send a filename", async () => {
    const fetches: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetches.push(url);
        if (url.includes("/ai/generate-image") && !url.includes("suggest")) {
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        if (url.includes("/ai/upscale")) {
          const body = jsonBody(init);
          expect(body.image).toBe(PNG_1X1);
          expect(body.image).not.toBe("image_0.png");
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const { client, server } = await connectedClient();
    try {
      const generated = await client.callTool({
        name: "nai_generate_image",
        arguments: { prompt: "1girl", seed: 1 },
      });
      const gen = generated.structuredContent as {
        image_id: string;
        image_url: string;
        images: Array<{ filename: string; url: string }>;
        files?: unknown;
      };
      expect(generated.isError).not.toBe(true);
      expect(gen.files).toBeUndefined();
      expect(gen.image_id).toMatch(/^img_[a-f0-9]{32}$/);
      expect(gen.image_url).toBe(
        `https://nai.hoshinoaya.com/i/${gen.image_id}.webp`,
      );
      expect(gen.images[0]?.filename).toBe("image_0.png");
      expect(gen.images[0]?.url).toBe(gen.image_url);
      expect(generated._meta?.["openai/outputTemplate"]).toBeUndefined();
      expect(generated._meta?.mcp_tool_result).toBeUndefined();

      const preview = await client.callTool({
        name: IMAGE_WIDGET_RENDER_TOOL,
        arguments: {
          image_id: gen.image_id,
          model: "nai-diffusion-5-full",
          seed: 1,
        },
      });
      expect(preview.isError).not.toBe(true);
      expect(preview._meta).toMatchObject({
        ui: { resourceUri: IMAGE_WIDGET_URI },
        "openai/outputTemplate": IMAGE_WIDGET_URI,
        mcp_tool_result: {
          structuredContent: { image_id: gen.image_id },
        },
        call_tool_result: {
          structuredContent: { image_id: gen.image_id },
        },
      });

      const upscaled = await client.callTool({
        name: "nai_upscale",
        arguments: { image: gen.image_id },
      });
      const up = upscaled.structuredContent as { image_id: string };
      expect(upscaled.isError).not.toBe(true);
      expect(up.image_id).toMatch(/^img_[a-f0-9]{32}$/);
      expect(up.image_id).not.toBe(gen.image_id);
      expect(fetches.some((u) => u.includes("/ai/upscale"))).toBe(true);

      const reloaded = await client.callTool({
        name: "nai_get_image",
        arguments: { image_id: gen.image_id },
      });
      expect(reloaded.isError).not.toBe(true);
      const got = reloaded.structuredContent as {
        image_id: string;
        image_url: string;
      };
      expect(got.image_id).toBe(gen.image_id);
      expect(got.image_url).toBe(gen.image_url);

      const resource = await client.readResource({
        uri: `nai://image/${gen.image_id}`,
      });
      expect(resource.contents[0]).toMatchObject({
        mimeType: "image/png",
        blob: PNG_1X1,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("uses V5 for img2img and resets to V5 Full after an explicit V4.5 request", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(jsonBody(init));
      return new Response(pngZip(), { headers: { "content-type": "application/zip" } });
    });
    const { client, server } = await connectedClient();
    try {
      const model = "nai-diffusion-5-full";
      const result = await client.callTool({
        name: "nai_generate_image",
        arguments: {
          prompt: "portrait", action: "img2img", image: PNG_1X1,
          director_references: [{ type: "costume", image: PNG_1X1, strength: 4 }],
        },
      });
      expect(result.structuredContent).toMatchObject({
        model, image_id: expect.stringMatching(/^img_/), image_url: expect.stringContaining("/i/"),
      });
      expect(bodies[0]).toMatchObject({
        model,
        action: "img2img",
        parameters: {
          image: PNG_1X1,
          v4_prompt: { caption: { base_caption: "portrait", char_captions: [] } },
          v4_negative_prompt: { caption: { base_caption: "", char_captions: [] } },
          director_reference_images: [PNG_1X1],
          director_reference_descriptions: [{ caption: { base_caption: "costume" } }],
          director_reference_strength_values: [4],
          director_reference_secondary_strength_values: [0],
        },
      });
      const legacy = await client.callTool({
        name: "nai_generate_image",
        arguments: { model: "nai-diffusion-4-5-full", prompt: "mountains" },
      });
      expect(legacy.structuredContent).toMatchObject({ model: "nai-diffusion-4-5-full" });
      expect(bodies[1]).toMatchObject({
        model: "nai-diffusion-4-5-full",
        parameters: { params_version: 3, steps: 28, scale: 5 },
      });
      const next = await client.callTool({
        name: "nai_generate_image", arguments: { prompt: "sunset" },
      });
      expect(next.structuredContent).toMatchObject({ model });
      expect(bodies[2]).toMatchObject({
        model,
        parameters: { params_version: 4, steps: 23, scale: 7 },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("suggests tags for V5 Full unless an older model is requested", async () => {
    const models: Array<string | null> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      models.push(new URL(String(input)).searchParams.get("model"));
      return Response.json({ tags: [] });
    });
    const { client, server } = await connectedClient();
    try {
      for (const args of [{ prompt: "sky" }, { prompt: "sky", model: "nai-diffusion-4-5-full" }]) {
        const result = await client.callTool({ name: "nai_suggest_tags", arguments: args });
        expect(result.isError).not.toBe(true);
      }
      expect(models).toEqual(["nai-diffusion-5-full", "nai-diffusion-4-5-full"]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses V5 vibes before any billable encode or generation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { client, server } = await connectedClient();
    try {
      const model = "nai-diffusion-5-curated";
      const results = [
        await client.callTool({
          name: "nai_encode_vibe", arguments: { model, image: PNG_1X1 },
        }),
        await client.callTool({
          name: "nai_generate_image",
          arguments: { prompt: "lake", reference_images: [{ image: PNG_1X1 }] },
        }),
      ];
      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Vibe Transfer") });
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("caches encode-vibe across two generate calls with the same PNG ref", async () => {
    let encodeCalls = 0;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/ai/encode-vibe")) {
          encodeCalls += 1;
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (url.includes("/ai/generate-image") && !url.includes("suggest")) {
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const { client, server } = await connectedClient();
    try {
      const args = {
        model: "nai-diffusion-4-5-full",
        prompt: "landscape",
        seed: 9,
        reference_images: [{ image: PNG_1X1, strength: 0.7 }],
      };
      const first = await client.callTool({
        name: "nai_generate_image",
        arguments: args,
      });
      const second = await client.callTool({
        name: "nai_generate_image",
        arguments: args,
      });
      expect(first.isError).not.toBe(true);
      expect(second.isError).not.toBe(true);
      expect(encodeCalls).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("sends the vibe_id stored information_extracted to generate-image", async () => {
    let generateBody: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/ai/encode-vibe")) {
          return new Response(new Uint8Array([9, 8, 7, 6]), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (url.includes("/ai/generate-image") && !url.includes("suggest")) {
          generateBody = jsonBody(init);
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const { client, server } = await connectedClient();
    try {
      const encoded = await client.callTool({
        name: "nai_encode_vibe",
        arguments: { image: PNG_1X1, information_extracted: 0.42 },
      });
      expect(encoded.isError).not.toBe(true);
      expect(encoded.structuredContent).toMatchObject({ model: "nai-diffusion-4-5-full" });
      const vibeId = (encoded.structuredContent as { vibe_id: string }).vibe_id;
      expect(vibeId).toMatch(/^vibe_[a-f0-9]{32}$/);

      const generated = await client.callTool({
        name: "nai_generate_image",
        arguments: {
          model: "nai-diffusion-4-5-full",
          prompt: "landscape",
          seed: 3,
          reference_images: [{ image: vibeId, strength: 0.7 }],
        },
      });
      expect(generated.isError).not.toBe(true);
      const parameters = generateBody.parameters as {
        reference_information_extracted_multiple?: number[];
      };
      expect(parameters.reference_information_extracted_multiple).toEqual([0.42]);

      const conflict = await client.callTool({
        name: "nai_generate_image",
        arguments: {
          model: "nai-diffusion-4-5-full",
          prompt: "landscape",
          seed: 4,
          reference_images: [
            { image: vibeId, strength: 0.7, information_extracted: 0.9 },
          ],
        },
      });
      expect(conflict.isError).toBe(true);
      const conflictText = (conflict.content[0] as { text?: string }).text ?? "";
      expect(conflictText).toMatch(/does not match vibe_id/);

      const wrongModel = await client.callTool({
        name: "nai_generate_image",
        arguments: {
          prompt: "landscape",
          seed: 5,
          model: "nai-diffusion-4-full",
          reference_images: [{ image: vibeId, strength: 0.7 }],
        },
      });
      expect(wrongModel.isError).toBe(true);
      const modelText = (wrongModel.content[0] as { text?: string }).text ?? "";
      expect(modelText).toMatch(/encoded for nai-diffusion-4-5-full/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("errors when vibe_id cannot be stored after encode", async () => {
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/ai/encode-vibe")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const env = testEnv();
    const origPut = env.OAUTH_KV.put.bind(env.OAUTH_KV);
    env.OAUTH_KV.put = (async (key, value, opts) => {
      if (String(key).startsWith("vibe:vibe_")) {
        throw new Error("kv write failed");
      }
      return origPut(key, value, opts);
    }) as typeof env.OAUTH_KV.put;

    const { client, server } = await connectedClient(env);
    try {
      const encoded = await client.callTool({
        name: "nai_encode_vibe",
        arguments: { image: PNG_1X1 },
      });
      expect(encoded.isError).toBe(true);
      const text = (encoded.content[0] as { text?: string }).text ?? "";
      expect(text).toMatch(/vibe_id could not be stored/);
      expect(encoded._meta?.mcp_tool_result).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects more than four unique preview ids instead of truncating", async () => {
    const ids = ["aa", "bb", "cc", "dd", "ee"].map((hex) => "img_" + hex.repeat(16));
    expect(() =>
      collectPreviewImageIds({ image_id: ids[0], image_ids: ids.slice(1) }),
    ).toThrow(HttpError);
    expect(() =>
      collectPreviewImageIds({ image_id: ids[0], image_ids: ids.slice(1) }),
    ).toThrow(/at most 4 unique images/);
    expect(
      collectPreviewImageIds({
        image_id: ids[0],
        image_ids: [ids[0]!, ids[1]!, ids[2]!, ids[3]!],
      }),
    ).toEqual(ids.slice(0, 4));

    const { client, server } = await connectedClient();
    try {
      const excess = await client.callTool({
        name: IMAGE_WIDGET_RENDER_TOOL,
        arguments: { image_id: ids[0], image_ids: ids.slice(1) },
      });
      expect(excess.isError).toBe(true);
      const text = (excess.content[0] as { text?: string }).text ?? "";
      expect(text).toMatch(/at most 4 unique images/);
      expect(excess._meta).toMatchObject({
        ui: { resourceUri: IMAGE_WIDGET_URI },
        "openai/outputTemplate": IMAGE_WIDGET_URI,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("generate still mounts the preview when image_id cannot be stored", async () => {
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/ai/generate-image") && !url.includes("suggest")) {
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const env = testEnv({ IMG_BUCKET: undefined });

    const { client, server } = await connectedClient(env);
    try {
      const generated = await client.callTool({
        name: "nai_generate_image",
        arguments: { prompt: "1girl", seed: 1 },
      });
      expect(generated.isError).not.toBe(true);
      expect(generated.structuredContent).toMatchObject({ image_id: null });
      expect(generated._meta).toMatchObject({
        ui: { resourceUri: IMAGE_WIDGET_URI },
        "openai/outputTemplate": IMAGE_WIDGET_URI,
        mcp_tool_result: {
          structuredContent: { image_id: null },
        },
      });
      expect(generated.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ]),
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("render preview requires an image_id and still binds the widget on errors", async () => {
    const { client, server } = await connectedClient();
    try {
      const empty = await client.callTool({
        name: IMAGE_WIDGET_RENDER_TOOL,
        arguments: {},
      });
      expect(empty.isError).toBe(true);
      const text = (empty.content[0] as { text?: string }).text ?? "";
      expect(text).toMatch(/image_id or image_ids/);
      expect(empty._meta).toMatchObject({
        ui: { resourceUri: IMAGE_WIDGET_URI },
        "openai/outputTemplate": IMAGE_WIDGET_URI,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("handleMcp publishes image_url on the request origin", async () => {
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/ai/generate-image") && !url.includes("suggest")) {
          return new Response(pngZip(), {
            headers: { "content-type": "application/zip" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    );

    const env = testEnv();
    const ctx = testExecutionContext();
    const transport = new StreamableHTTPClientTransport(
      new URL("http://127.0.0.1:8787/mcp"),
      {
        requestInit: {
          headers: {
            Authorization: AUTH,
            Host: "127.0.0.1:8787",
          },
        },
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          if (!headers.has("Host")) headers.set("Host", "127.0.0.1:8787");
          return handleMcp(new Request(input, { ...init, headers }), env, ctx);
        },
      },
    );
    const client = new Client({ name: "origin-flow-test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const generated = await client.callTool({
        name: "nai_generate_image",
        arguments: { prompt: "1girl", seed: 1 },
      });
      expect(generated.isError).not.toBe(true);
      const gen = generated.structuredContent as { image_url: string };
      expect(gen.image_url).toMatch(
        /^http:\/\/127\.0\.0\.1:8787\/i\/img_[a-f0-9]{32}\.webp$/,
      );
    } finally {
      await client.close();
    }
  });

  it("returns resource-not-found for a missing image_id", async () => {
    const { client, server } = await connectedClient();
    try {
      const missing = "img_" + "11".repeat(16);
      try {
        await client.readResource({ uri: `nai://image/${missing}` });
        throw new Error("expected readResource to fail");
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/not found/);
        expect((err as { code?: number }).code).not.toBe(-32603);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

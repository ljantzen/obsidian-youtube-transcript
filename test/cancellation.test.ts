import { describe, it, expect } from "vitest";
import type { App } from "obsidian";
import { processWithOpenAI } from "../src/llm/openai";
import { processWithGemini } from "../src/llm/gemini";
import { processWithClaude } from "../src/llm/claude";
import { processWithCustomProvider } from "../src/llm/custom";
import { UserCancelledError } from "../src/llm/cancellation";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { CustomLLMProvider } from "../src/types";

// A cancelled token makes processTranscriptInChunks throw UserCancelledError
// before any request is sent, so these never reach requestUrl (which the
// obsidian mock rejects by default) and don't need network mocking.
const fakeApp = {} as unknown as App;
const cancelledToken = { cancelled: true };

describe("Cancellation propagation out of LLM providers", () => {
  it("OpenAI: rethrows UserCancelledError instead of wrapping it into a generic error", async () => {
    const settings = { ...DEFAULT_SETTINGS, openaiKey: "sk-test" };
    await expect(
      processWithOpenAI(fakeApp, "transcript", false, settings, undefined, undefined, undefined, cancelledToken),
    ).rejects.toBeInstanceOf(UserCancelledError);
  });

  it("Gemini: rethrows UserCancelledError instead of wrapping it into a generic error", async () => {
    const settings = { ...DEFAULT_SETTINGS, geminiKey: "AIza-test" };
    await expect(
      processWithGemini(fakeApp, "transcript", false, settings, undefined, undefined, undefined, cancelledToken),
    ).rejects.toBeInstanceOf(UserCancelledError);
  });

  it("Claude: rethrows UserCancelledError instead of wrapping it into a generic error", async () => {
    const settings = { ...DEFAULT_SETTINGS, claudeKey: "sk-ant-test" };
    await expect(
      processWithClaude(fakeApp, "transcript", false, settings, undefined, undefined, undefined, cancelledToken),
    ).rejects.toBeInstanceOf(UserCancelledError);
  });

  it("Custom provider: rethrows UserCancelledError instead of wrapping it into a generic error", async () => {
    const settings = { ...DEFAULT_SETTINGS };
    const provider: CustomLLMProvider = {
      id: "custom-1",
      name: "Custom",
      endpoint: "https://example.com/v1/chat/completions",
      apiKey: "key",
      model: "custom-model",
      timeout: 1,
    };
    await expect(
      processWithCustomProvider(fakeApp, "transcript", false, settings, provider, undefined, undefined, undefined, cancelledToken),
    ).rejects.toBeInstanceOf(UserCancelledError);
  });
});

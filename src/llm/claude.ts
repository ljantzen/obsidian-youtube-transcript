import { Notice, App, requestUrl } from "obsidian";

interface ApiErrorBody { error?: { message?: string } }
interface ClaudeResponseBody { content?: Array<{ type?: string; text?: string }>; stop_reason?: string }
import type {
  YouTubeTranscriptPluginSettings,
  LLMResponse,
  StatusCallback,
  RetryModalConstructor,
  CancellationToken,
} from "../types";
import { DEFAULT_SETTINGS } from "../settings";
import { validateClaudeModelName } from "../utils";
import { parseLLMResponse, getProcessingStatusMessage } from "./parser";
import {
  processTranscriptInChunks,
  createChunkedProcessingState,
  type LLMCompletion,
} from "./chunking";
import { UserCancelledError } from "./cancellation";
import { raceWithTimeout } from "./requestTimeout";

export async function processWithClaude(
  app: App,
  transcript: string,
  generateSummary: boolean,
  settings: YouTubeTranscriptPluginSettings,
  statusCallback?: StatusCallback,
  RetryModal?: RetryModalConstructor,
  transcriptLanguageCode?: string,
  cancellationToken?: CancellationToken,
): Promise<LLMResponse> {
  if (!settings.claudeKey || settings.claudeKey.trim() === "") {
    console.debug(
      "processWithClaude: No Claude key, returning transcript without summary",
    );
    new Notice(
      "Claude processing requested but API key is not configured. Using raw transcript instead.",
    );
    return { transcript, summary: null };
  }

  console.debug("processWithClaude: generateSummary =", generateSummary);

  if (statusCallback) statusCallback(getProcessingStatusMessage("Claude"));

  const prompt = settings.prompt || DEFAULT_SETTINGS.prompt;
  const chunkState = createChunkedProcessingState();

  const requestCompletion = async (
    fullPrompt: string,
  ): Promise<LLMCompletion> => {
    const timeoutMinutes = settings.openaiTimeout || 1;
    const timeoutMs = timeoutMinutes * 60 * 1000;
    const timeoutMessage = `Claude request timed out after ${timeoutMinutes} minute${timeoutMinutes !== 1 ? "s" : ""}`;

    const apiKey = settings.claudeKey.trim();
    const model = settings.claudeModel || DEFAULT_SETTINGS.claudeModel;

    // Validate Claude model name format
    if (!validateClaudeModelName(model)) {
      const errorMsg = `Invalid Claude model name: "${model}". Expected a Claude model ID in the form claude-<family>-<version>, e.g. claude-opus-5, claude-sonnet-5, claude-haiku-4-5, claude-opus-4-1-20250805. Please check your model selection in settings.`;
      new Notice(errorMsg);
      throw new Error(errorMsg);
    }

    const requestPromise = requestUrl({
      url: "https://api.anthropic.com/v1/messages",
      method: "POST",
      throw: false,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: model,
        max_tokens: getClaudeMaxOutputTokens(model),
        messages: [
          {
            role: "user",
            content: fullPrompt,
          },
        ],
      }),
    });

    const response = await raceWithTimeout(requestPromise, timeoutMs, timeoutMessage);

    if (response.status < 200 || response.status >= 300) {
      const errorData = (response.json as ApiErrorBody | null) ?? {};

      if (response.status === 429) {
        if (statusCallback) statusCallback(null); // Hide notice
        const retryAfter =
          response.headers?.["retry-after"] ||
          response.headers?.["Retry-After"];
        let errorMsg = `Claude rate limit exceeded (429). You've made too many requests too quickly.`;
        if (retryAfter) {
          errorMsg += ` Please wait ${retryAfter} seconds before retrying.`;
        } else {
          errorMsg += ` Please wait a few minutes before retrying.`;
        }
        new Notice(errorMsg, 10000);
        throw new Error(errorMsg);
      }

      if (response.status === 401 || response.status === 403) {
        if (statusCallback) statusCallback(null); // Hide notice
        const errorMsg = `Claude API authentication error (${response.status}): Invalid API key. Please check your API key in settings.`;
        new Notice(errorMsg, 10000);
        throw new Error(errorMsg);
      }

      if (response.status === 404) {
        if (statusCallback) statusCallback(null); // Hide notice
        const errorDetail =
          errorData.error?.message || response.text || "Unknown error";
        const errorMsg = `Claude API error (404): Model "${model}" not found or invalid API endpoint. Please check that the model name is correct and your API key is valid.`;
        new Notice(errorMsg, 10000);
        throw new Error(
          `Claude API error (404): Model "${model}" not found or invalid API endpoint. Please check that the model name is correct and your API key is valid. Error: ${errorDetail}`,
        );
      }

      if (statusCallback) statusCallback(null); // Hide notice
      const errorMsg = `Claude API error: ${response.status} - ${errorData.error?.message || response.text || "Unknown error"}`;
      new Notice(errorMsg, 10000);
      throw new Error(errorMsg);
    }

    const data: ClaudeResponseBody = response.json as ClaudeResponseBody;
    const rawContent = data.content?.find((block) => block.type === "text")?.text;

    if (!rawContent) {
      if (statusCallback) statusCallback(null); // Hide notice
      throw new Error("No response from Claude");
    }

    return { text: rawContent.trim(), truncated: data.stop_reason === "max_tokens" };
  };

  const makeRequest = async (): Promise<LLMResponse> => {
    const responseContent = await processTranscriptInChunks({
      transcript,
      basePrompt: prompt,
      generateSummary,
      includeTimestampsInLLM: settings.includeTimestampsInLLM || false,
      forceLLMLanguage: settings.forceLLMLanguage || false,
      transcriptLanguageCode,
      providerName: "Claude",
      complete: requestCompletion,
      statusCallback,
      state: chunkState,
      cancellationToken,
    });
    return parseLLMResponse(responseContent.trim(), generateSummary);
  };

  try {
    return await makeRequest();
  } catch (error: unknown) {
    // Cancellation isn't a provider failure: let it propagate as-is so
    // main.ts's silent-abort check (error instanceof UserCancelledError)
    // still matches instead of this being re-wrapped into a shown error.
    if (error instanceof UserCancelledError) throw error;

    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";

    if (errorMessage.includes("404") || errorMessage.includes("status 404")) {
      const model = settings.claudeModel || DEFAULT_SETTINGS.claudeModel;
      if (statusCallback) statusCallback(null); // Hide notice
      const errorMsg = `Claude API error (404): Model "${model}" not found. Please check your model selection and API key in settings.`;
      new Notice(errorMsg, 10000);
      throw new Error(
        `Claude API error (404): Model "${model}" not found or invalid API endpoint. Please check that the model name is correct and your API key is valid. Common issues: model name typo, API key doesn't have access to Claude API, or API key is invalid.`,
      );
    }

    if (errorMessage.includes("timed out") && RetryModal) {
      if (statusCallback) statusCallback(null); // Hide notice before showing modal
      const shouldRetry = await new RetryModal(
        app,
        errorMessage,
        "Claude",
      ).waitForResponse();
      if (statusCallback) statusCallback(null); // Hide notice after modal closes

      if (shouldRetry === null) {
        throw new UserCancelledError("Transcript creation cancelled by user");
      }
      if (shouldRetry) {
        if (statusCallback) statusCallback("Retrying Claude processing...");
        try {
          return await makeRequest();
        } catch (retryError: unknown) {
          const retryErrorMessage =
            retryError instanceof Error ? retryError.message : "Unknown error";
          const errorMsg = `Failed to process transcript with Claude after retry: ${retryErrorMessage}`;
          new Notice(errorMsg, 10000);
          throw new Error(errorMsg);
        }
      } else {
        if (statusCallback) statusCallback(null); // Hide notice
        new Notice("Using raw transcript (Claude processing skipped)");
        return { transcript, summary: null };
      }
    }

    const isRateLimitError =
      errorMessage.toLowerCase().includes("rate limit") ||
      errorMessage.includes("429") ||
      errorMessage.toLowerCase().includes("too many requests");

    if (isRateLimitError && RetryModal) {
      if (statusCallback) statusCallback(null); // Hide notice before showing modal
      const shouldRetry = await new RetryModal(
        app,
        errorMessage +
          "\n\nYou can retry after waiting a few minutes, or use the raw transcript without Claude processing.",
        "Claude",
      ).waitForResponse();
      if (statusCallback) statusCallback(null); // Hide notice after modal closes

      if (shouldRetry === null) {
        throw new UserCancelledError("Transcript creation cancelled by user");
      }
      if (shouldRetry) {
        if (statusCallback)
          statusCallback(
            "Waiting before retrying Claude processing (rate limit)...",
          );
        await new Promise((resolve) => window.setTimeout(resolve, 60000));
        if (statusCallback) statusCallback("Retrying Claude processing...");
        try {
          return await makeRequest();
        } catch (retryError: unknown) {
          const retryErrorMessage =
            retryError instanceof Error ? retryError.message : "Unknown error";
          const isStillRateLimited =
            retryErrorMessage.toLowerCase().includes("rate limit") ||
            retryErrorMessage.includes("429") ||
            retryErrorMessage.toLowerCase().includes("too many requests");
          if (isStillRateLimited) {
            if (statusCallback) statusCallback(null); // Hide notice
            new Notice("Still rate limited. Using raw transcript instead.");
            return { transcript, summary: null };
          }
          const errorMsg = `Failed to process transcript with Claude after retry: ${retryErrorMessage}`;
          new Notice(errorMsg, 10000);
          throw new Error(errorMsg);
        }
      } else {
        if (statusCallback) statusCallback(null); // Hide notice
        new Notice(
          "Using raw transcript (Claude processing skipped due to rate limit)",
        );
        return { transcript, summary: null };
      }
    }

    if (statusCallback) statusCallback(null); // Hide notice
    const errorMsg = `Failed to process transcript with Claude: ${errorMessage}`;
    new Notice(errorMsg, 10000);
    console.error("Claude processing error:", error);
    throw new Error(errorMsg);
  }
}

/**
 * Output token limit to request. Legacy Claude 3 and 3.5 models reject values
 * above their smaller limits; newer models allow far more.
 */
export function getClaudeMaxOutputTokens(model: string): number {
  if (/^claude-3-(haiku|sonnet|opus)-/.test(model)) return 4096;
  if (/^claude-3-5-/.test(model)) return 8192;
  return 16000;
}

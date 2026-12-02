import type { TFile } from "obsidian";

// LLM provider identifier: built-in providers ("openai", "gemini", "claude") or custom provider ID
export type LLMProvider = string;

export interface TranscriptSegment {
  text: string;
  startTime: number; // in seconds
  duration?: number; // in seconds, if available from source
}

export interface CustomLLMProvider {
  id: string;
  name: string;
  endpoint: string;
  apiKey: string;
  model: string;
  timeout: number; // Timeout in minutes
  customHeaders?: Record<string, string>; // Optional custom headers (e.g., HTTP-Referer, X-Title for OpenRouter)
}

export interface SavedPrompt {
  id: string;
  name: string;
  body: string;
}

// Canonical identifiers for the fields the plugin can write into note frontmatter
export type FrontmatterFieldId =
  | "title"
  | "url"
  | "videoId"
  | "channel"
  | "channelId"
  | "channelUrl"
  | "duration"
  | "views"
  | "published"
  | "description"
  | "isLive"
  | "isPrivate"
  | "isUnlisted";

export interface FrontmatterFieldConfig {
  enabled: boolean; // Whether this field is written to frontmatter
  key: string; // The property key used in frontmatter (user-customizable)
}

export type FrontmatterFieldsSettings = Record<
  FrontmatterFieldId,
  FrontmatterFieldConfig
>;

export interface YouTubeTranscriptPluginSettings {
  useLLMProcessing: boolean; // Whether to use LLM processing for transcripts
  llmProvider: LLMProvider;
  customProviders: CustomLLMProvider[]; // Array of custom LLM providers
  openaiKey: string;
  openaiModel: string;
  geminiKey: string;
  geminiModel: string;
  claudeKey: string;
  claudeModel: string;
  prompt: string; // Legacy global prompt; kept only for one-time migration to savedPrompts, no longer user-facing
  savedPrompts: SavedPrompt[]; // User-managed named prompts (the built-in "Default" is not stored here)
  lastSelectedPromptId: string; // Which prompt (DEFAULT_PROMPT_ID or a SavedPrompt.id) was last used/selected
  openaiTimeout: number; // Timeout in minutes
  includeVideoUrl: boolean;
  generateSummary: boolean;
  tagWithChannelName: boolean; // Whether to tag notes with the YouTube channel name
  includeTimestamps: boolean; // Whether to include timestamps in transcripts
  timestampFrequency: number; // How often to show timestamps (in seconds). 0 = every sentence, >0 = every N seconds
  includeTimestampsInLLM: boolean; // Whether to include timestamps in LLM-processed transcripts
  localVideoDirectory: string; // Filesystem directory where local video files are stored (empty = use YouTube URLs)
  savedDirectories: string[]; // List of user-configurable directories for storing transcript files
  defaultDirectory: string | null; // Default directory from savedDirectories to use when creating new files (null = use current file's directory)
  fileFormats: ("markdown" | "pdf" | "srt")[]; // Available file formats for saved transcripts
  createNewFile: boolean; // Whether to create a new file by default (can be overridden in the modal)
  createCoverNote: boolean; // When enabled, a markdown cover note will be created for PDF and/or SRT files
  coverNoteLocation: string; // Location/path where cover notes should be created (supports {ChannelName}, {VideoName})
  attachmentFolder: string; // Subfolder name for PDF/SRT files nested under cover note location (empty = use video title)
  defaultSrtFileName: string; // Template for SRT file names. Supports {VideoName}, {ChannelName}. Default: "{VideoName}"
  srtUseReadingSpeed: boolean; // When enabled, SRT cue duration is computed from a reading speed instead of actual segment timing
  srtReadingSpeedWpm: number; // Reading speed (words per minute) used to compute SRT cue duration when srtUseReadingSpeed is enabled
  coverNoteTemplate: string; // Path to template file for cover notes (empty = use default template)
  defaultCoverNoteName: string; // Template for cover note file names. Supports {VideoName}, {ChannelName}. Default: "{VideoName}"
  singleLineTranscript: boolean; // When enabled, transcript will be kept on a single line without line breaks
  preferredLanguage: string; // Preferred transcript language code (e.g., "en", "es", "fr"). Empty = auto-select (prefers English)
  forceLLMLanguage: boolean; // When enabled, LLM output will be forced to match the transcript language
  defaultNoteName: string; // Template for note names. Supports {VideoName}, {ChannelName}. Default: "{VideoName}"
  checkForDuplicates: boolean; // When enabled, prevents creating a new note if one already exists for the same video
  duplicateCheckProperty: string; // The frontmatter property to check for duplicate detection (e.g., "url")
  allowClipboardAccess: boolean; // When enabled, the plugin may read the clipboard to prefill the URL field and power the clipboard command
  removeTrackingParams: boolean; // When enabled, tracking parameters (si, feature, utm_*, ...) are removed from pasted and clipboard YouTube URLs
  preventMobileScreenLock: boolean; // When enabled on mobile (Android/iOS), requests a screen wake lock while fetching/processing a transcript
  frontmatterFields: FrontmatterFieldsSettings; // Per-field include/exclude and custom key name for generated frontmatter
}

export interface CaptionTrack {
  languageCode: string;
  baseUrl: string;
}

export interface VideoDetails {
  [key: string]: unknown; // Allow any fields from YouTube API
  title?: string;
  author?: string;
  videoId?: string;
  lengthSeconds?: string;
  viewCount?: string;
  publishDate?: string;
  description?: string;
  channelId?: string;
  isLiveContent?: boolean;
  isPrivate?: boolean;
  isUnlisted?: boolean;
  keywords?: string[];
  shortDescription?: string;
  thumbnail?: {
    thumbnails?: Array<{
      url?: string;
      width?: number;
      height?: number;
    }>;
  };
}

export interface TranscriptResult {
  transcript: string;
  title: string;
  summary: string | null;
  channelName: string | null;
  videoDetails: VideoDetails | null;
  segments: TranscriptSegment[];
}

export type FileFormat = "markdown" | "pdf" | "srt";

/**
 * Shared mutable flag set by the Cancel button on YouTubeUrlModal while a
 * fetch/LLM job it started is still running. Checked cooperatively between
 * chunks, between file formats, and before file creation — it can't abort an
 * in-flight HTTP request (Obsidian's requestUrl has no AbortSignal), but it
 * stops the job at the next checkpoint instead of letting it run to completion.
 */
export interface CancellationToken {
  cancelled: boolean;
}

export interface ProcessTranscriptOptions {
  url: string;
  createNewFile: boolean;
  includeVideoUrl: boolean;
  generateSummary: boolean;
  useLLM: boolean;
  llmProvider: LLMProvider;
  selectedDirectory: string | null;
  tagWithChannelName: boolean;
  fileFormat: FileFormat;
  languageCode: string | null;
  promptText: string;
  disableCoverNote?: boolean;
  fileFormats?: FileFormat[];
  skipDuplicateCheck?: boolean;
  cancellationToken?: CancellationToken;
}

export interface TranscriptFileOptions {
  activeFile: TFile | null;
  videoTitle: string;
  transcript: string;
  videoUrl: string;
  summary: string | null;
  includeVideoUrl: boolean;
  selectedDirectory: string | null;
  channelName: string | null;
  tagWithChannelName: boolean;
  fileFormat: FileFormat;
  videoDetails: VideoDetails | null;
  segments?: TranscriptSegment[];
  disableCoverNote?: boolean;
  fileFormats?: FileFormat[];
}

export interface LLMResponse {
  transcript: string;
  summary: string | null;
}

export type StatusCallback = (status: string | null) => void;

export interface RetryModalConstructor {
  new (app: unknown, errorMessage: string, providerName: string): {
    waitForResponse(): Promise<boolean | null>;
  };
}

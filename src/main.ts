import {
  Plugin,
  MarkdownView,
  Notice,
  TFile,
  TFolder,
  Platform,
} from "obsidian";
import type {
  YouTubeTranscriptPluginSettings,
  LLMProvider,
  VideoDetails,
  FileFormat,
  ProcessTranscriptOptions,
  TranscriptFileOptions,
  SavedPrompt,
} from "./types";
import { DEFAULT_SETTINGS, DEFAULT_PROMPT } from "./settings";
import {
  migrateLegacyPrompt,
  resolveEffectivePromptText,
  generateSavedPromptId,
} from "./prompts";
import { extractVideoId, sanitizeFilename, validateClaudeModelName, sanitizeTagName, sanitizeExternalMarkdown } from "./utils";
import { hasProviderKey as hasProviderKeyFn } from "./providerUtils";
import { replaceTemplateVariables } from "./utils/templateVariables";
import { normalizeVaultPath } from "./utils/pathUtils";
import { buildFrontmatterLines, mergeFrontmatterFields } from "./utils/frontmatter";
import { getYouTubeTranscript } from "./youtube";
import { requestWakeLock, releaseWakeLock } from "./utils/wakeLock";
import { getFormatHandler } from "./fileFormatHandlers";
import {
  YouTubeUrlModal,
  RetryConfirmationModal,
  DuplicateNoteErrorModal,
  MultipleFormatsWithCoverNoteModal,
  TranscriptFetchErrorModal,
} from "./modals";
import { YouTubeTranscriptSettingTab } from "./settingsTab";
import { UserCancelledError, throwIfCancelled } from "./llm/cancellation";

export default class YouTubeTranscriptPlugin extends Plugin {
  settings: YouTubeTranscriptPluginSettings;
  private processingVideoIds = new Set<string>();

  async onload() {
    await this.loadSettings();

    // This creates an icon in the left ribbon.
    this.addRibbonIcon("closed-caption", "YouTube transcript", () => {
      this.fetchTranscript();
    });

    // This adds a settings tab so the user can configure various aspects of the plugin
    this.addSettingTab(
      new YouTubeTranscriptSettingTab(
        this.app,
        this,
        this.settings,
        () => this.saveSettings(),
      ),
    );

    // This adds a simple command that can be triggered anywhere
    this.addCommand({
      id: "fetch-youtube-transcript",
      name: "Fetch YouTube transcript",
      callback: () => {
        this.fetchTranscript();
      },
    });

    // This adds a command that fetches transcript from clipboard using default settings
    this.addCommand({
      id: "fetch-youtube-transcript-from-clipboard",
      name: "Fetch YouTube transcript from clipboard",
      callback: () => {
        void this.fetchTranscriptFromClipboard();
      },
    });
  }

  onunload() {
    // Plugin cleanup if needed
  }

  async loadSettings() {
    const loadedData: Record<string, unknown> | null = (await this.loadData()) as Record<string, unknown> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loadedData);
    // Always rebuild as a fresh object (rather than falling back to the
    // shared DEFAULT_SETTINGS.frontmatterFields reference) so settings-tab
    // edits never mutate the module-level defaults, and so fields added in
    // later versions get merged in even if a partial object was saved.
    this.settings.frontmatterFields = mergeFrontmatterFields(
      loadedData?.frontmatterFields as Parameters<typeof mergeFrontmatterFields>[0],
    );
    await this.runSettingsMigrations(loadedData);
  }

  private async runSettingsMigrations(loadedData: Record<string, unknown> | null) {
    let changed = false;

    // useLLMProcessing: infer from old "none" provider
    if (loadedData?.useLLMProcessing === undefined) {
      const oldProvider = loadedData?.llmProvider;
      this.settings.useLLMProcessing = oldProvider !== "none" && oldProvider !== undefined;
      changed = true;
    }

    // llmProvider: infer from saved keys if was "none" or missing
    if (
      this.settings.llmProvider === undefined ||
      (loadedData?.llmProvider as string) === "none"
    ) {
      if (this.settings.openaiKey?.trim()) {
        this.settings.llmProvider = "openai";
      } else if (this.settings.geminiKey?.trim()) {
        this.settings.llmProvider = "gemini";
      } else if (this.settings.claudeKey?.trim()) {
        this.settings.llmProvider = "claude";
      } else {
        this.settings.llmProvider = DEFAULT_SETTINGS.llmProvider;
      }
      changed = true;
    }

    // claudeModel: migrate v3 model names to v4
    if (this.settings.claudeModel && !validateClaudeModelName(this.settings.claudeModel)) {
      this.settings.claudeModel = this.settings.claudeModel.includes("opus")
        ? "claude-opus-4-20250514"
        : DEFAULT_SETTINGS.claudeModel;
      changed = true;
    }

    // prompt → savedPrompts/lastSelectedPromptId: one-time migration from the old
    // single global prompt field to named saved prompts (Default is now fixed).
    if (loadedData?.savedPrompts === undefined) {
      const migrated = migrateLegacyPrompt({
        legacyPrompt: this.settings.prompt,
        savedPrompts: this.settings.savedPrompts ?? [],
        lastSelectedPromptId: loadedData?.lastSelectedPromptId as string | undefined,
      });
      this.settings.savedPrompts = migrated.savedPrompts;
      this.settings.lastSelectedPromptId = migrated.lastSelectedPromptId;
      this.settings.prompt = DEFAULT_PROMPT; // legacy field, no longer meaningful on disk
      if (migrated.changed) changed = true;
    }

    // openaiTimeout: repair zero/negative saved value
    if (!this.settings.openaiTimeout || this.settings.openaiTimeout <= 0) {
      this.settings.openaiTimeout = DEFAULT_SETTINGS.openaiTimeout;
      changed = true;
    }

    // includeTimestamps: coerce non-boolean saved value
    if (typeof this.settings.includeTimestamps !== "boolean") {
      this.settings.includeTimestamps =
        (this.settings.includeTimestamps as unknown) === true ||
        String(this.settings.includeTimestamps).toLowerCase() === "true";
      changed = true;
    }

    // fileFormat (string) → fileFormats (array)
    const settingsRecord = this.settings as unknown as Record<string, unknown>;
    if ("fileFormat" in settingsRecord && settingsRecord.fileFormat !== undefined) {
      const oldFormat = (settingsRecord.fileFormat as unknown) as "markdown" | "pdf" | "srt";
      delete settingsRecord.fileFormat;
      this.settings.fileFormats = [oldFormat];
      changed = true;
    }

    // fileFormats: repair empty array (Object.assign won't override a saved [])
    if (this.settings.fileFormats.length === 0) {
      this.settings.fileFormats = DEFAULT_SETTINGS.fileFormats;
      changed = true;
    }

    // defaultDirectory: cross-validate against savedDirectories
    if (
      this.settings.defaultDirectory &&
      !(this.settings.savedDirectories ?? []).includes(this.settings.defaultDirectory)
    ) {
      this.settings.defaultDirectory = null;
      changed = true;
    }

    // Migrate PDF cover note settings to generic cover note settings
    if (loadedData && "createPdfCoverNote" in loadedData) {
      this.settings.createCoverNote = loadedData.createPdfCoverNote as boolean;
      changed = true;
    }
    if (loadedData && "pdfCoverNoteLocation" in loadedData) {
      this.settings.coverNoteLocation = loadedData.pdfCoverNoteLocation as string;
      changed = true;
    }
    if (loadedData && "pdfAttachmentFolder" in loadedData) {
      this.settings.attachmentFolder = loadedData.pdfAttachmentFolder as string;
      changed = true;
    }
    if (loadedData && "pdfCoverNoteTemplate" in loadedData) {
      this.settings.coverNoteTemplate = loadedData.pdfCoverNoteTemplate as string;
      changed = true;
    }

    // Remove obsolete fields
    const obsoleteFields = ["nestPdfUnderCoverNote", "useAttachmentFolderForPdf", "pdfAttachmentFolderName", "createPdfCoverNote", "pdfCoverNoteLocation", "pdfAttachmentFolder", "pdfCoverNoteTemplate", "srtLocation"] as const;
    for (const field of obsoleteFields) {
      if (field in settingsRecord) {
        delete settingsRecord[field as string];
        changed = true;
      }
    }

    if (changed) await this.saveSettings();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  hasProviderKey(provider: LLMProvider): boolean {
    return hasProviderKeyFn(provider, this.settings);
  }

  fetchTranscript() {
    new YouTubeUrlModal(
      this.app,
      this.settings,
      {
        hasProviderKey: (provider: LLMProvider) => this.hasProviderKey(provider),
        findDuplicateNote: (videoId: string) => this.findDuplicateNote(videoId),
        saveNewPrompt: async (name: string, body: string) => {
          const newPrompt: SavedPrompt = {
            id: generateSavedPromptId(this.settings.savedPrompts),
            name,
            body,
          };
          this.settings.savedPrompts.push(newPrompt);
          await this.saveSettings();
          return newPrompt;
        },
      },
      async ({
        url,
        createNewFile,
        includeVideoUrl,
        generateSummary,
        useLLM,
        llmProvider,
        selectedDirectory,
        tagWithChannelName,
        fileFormats,
        languageCode,
        promptText,
        selectedPromptId,
        cancellationToken,
      }) => {
        this.settings.lastSelectedPromptId = selectedPromptId;
        await this.saveSettings();

        // Check for conflict: Markdown + (PDF or SRT) with cover notes enabled
        const hasMarkdown = fileFormats.includes("markdown");
        const hasPdfOrSrt = fileFormats.includes("pdf") || fileFormats.includes("srt");
        const disableCoverNote = hasMarkdown && hasPdfOrSrt && this.settings.createCoverNote;
        if (disableCoverNote) {
          new MultipleFormatsWithCoverNoteModal(this.app).open();
        }

        // Duplicate check once before the format loop — cover note created in the
        // first iteration would otherwise trigger a false positive in subsequent ones
        if (createNewFile && this.settings.checkForDuplicates) {
          const videoId = extractVideoId(url);
          const existingNote = videoId ? this.findDuplicateNote(videoId) : null;
          if (existingNote) {
            new DuplicateNoteErrorModal(this.app, existingNote).open();
            return;
          }
        }

        // Process each selected format. UserCancelledError is swallowed inside
        // processTranscript, so the loop checks the token itself to stop moving
        // on to the next format once Cancel has been clicked.
        for (const fileFormat of fileFormats) {
          if (cancellationToken?.cancelled) break;
          await this.processTranscript({
            url, createNewFile, includeVideoUrl, generateSummary, useLLM,
            llmProvider, selectedDirectory, tagWithChannelName,
            fileFormat, languageCode, promptText, disableCoverNote, fileFormats,
            skipDuplicateCheck: true,
            cancellationToken,
          });
        }
      },
    ).open();
  }

  async fetchTranscriptFromClipboard() {
    if (!(this.settings.allowClipboardAccess ?? true)) {
      new Notice("Clipboard access is disabled. Enable it in settings → YouTube transcript settings.", 10000);
      return;
    }
    try {
      // Read clipboard
      const clipboardText = await navigator.clipboard.readText();

      if (!clipboardText || clipboardText.trim() === "") {
        new Notice("No text found in clipboard", 10000);
        return;
      }

      // Extract all YouTube URLs from clipboard
      const { extractAllVideoUrls } = await import("./utils");
      const urls = extractAllVideoUrls(clipboardText, this.settings.removeTrackingParams ?? true);

      if (urls.length === 0) {
        new Notice("No YouTube URLs found in clipboard. Please copy a valid YouTube URL or video ID.", 10000);
        return;
      }

      // Use default settings
      let createNewFile = this.settings.createNewFile ?? false;
      const includeVideoUrl = this.settings.includeVideoUrl ?? false;
      const generateSummary = this.settings.generateSummary ?? false;
      const tagWithChannelName = this.settings.tagWithChannelName ?? false;
      const fileFormats = (this.settings.fileFormats && this.settings.fileFormats.length > 0)
        ? this.settings.fileFormats
        : ["markdown"];

      // PDF and SRT formats always require creating a new file
      if (fileFormats.includes("pdf") || fileFormats.includes("srt")) {
        createNewFile = true;
      }

      // Check for conflict: Markdown + (PDF or SRT) with cover notes enabled
      const hasMarkdown = fileFormats.includes("markdown");
      const hasPdfOrSrt = fileFormats.includes("pdf") || fileFormats.includes("srt");
      const disableCoverNote = hasMarkdown && hasPdfOrSrt && this.settings.createCoverNote;
      if (disableCoverNote) {
        new MultipleFormatsWithCoverNoteModal(this.app).open();
      }

      // Determine if LLM processing should be used
      const useLLM = this.settings.useLLMProcessing && this.hasProviderKey(this.settings.llmProvider);
      const llmProvider = this.settings.llmProvider;

      // Determine selected directory - use default directory if set, otherwise null
      const selectedDirectory = this.settings.defaultDirectory || null;

      // Use preferred language setting, or null for auto-select
      const languageCode = this.settings.preferredLanguage && this.settings.preferredLanguage.trim() !== ""
        ? this.settings.preferredLanguage
        : null;

      // No modal to pick a prompt here — use whichever prompt was last selected/edited there
      const promptText = resolveEffectivePromptText(this.settings, this.settings.lastSelectedPromptId);

      // Process each URL sequentially
      for (let i = 0; i < urls.length; i++) {
        // Show progress for multi-URL batch
        if (urls.length > 1) {
          new Notice(`Processing video ${i + 1} of ${urls.length}…`, 3000);
        }

        // Duplicate check once per URL before the format loop — cover note created in
        // the first format iteration would otherwise trigger a false positive in later ones
        if (createNewFile && this.settings.checkForDuplicates) {
          const videoId = extractVideoId(urls[i]);
          if (videoId) {
            const existingNote = this.findDuplicateNote(videoId);
            if (existingNote) {
              new DuplicateNoteErrorModal(this.app, existingNote).open();
              continue;
            }
          }
        }

        // Process each selected format for this URL
        for (const fileFormat of fileFormats) {
          await this.processTranscript({
            url: urls[i],
            createNewFile, includeVideoUrl, generateSummary, useLLM,
            llmProvider, selectedDirectory, tagWithChannelName,
            fileFormat: fileFormat as FileFormat,
            languageCode, promptText, disableCoverNote,
            skipDuplicateCheck: true,
          });
        }
      }
    } catch (error: unknown) {
      // Handle clipboard access errors
      if (error instanceof Error && error.name === "NotAllowedError") {
        new Notice("Clipboard access denied. Please grant clipboard permissions.", 10000);
      } else if (error instanceof Error && error.name === "NotFoundError") {
        new Notice("No text found in clipboard", 10000);
      } else {
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        new Notice(`Error reading clipboard: ${errorMessage}`, 10000);
        console.error("Clipboard read error:", error);
      }
    }
  }

  findDuplicateNote(videoId: string): TFile | null {
    const property = this.settings.duplicateCheckProperty || "url";
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      const propValue: unknown = cache?.frontmatter?.[property];
      if (typeof propValue === "string" && extractVideoId(propValue) === videoId) {
        return file;
      }
    }
    return null;
  }

  async processTranscript(options: ProcessTranscriptOptions) {
    const {
      url, createNewFile, includeVideoUrl, generateSummary, useLLM,
      llmProvider, selectedDirectory, tagWithChannelName, fileFormat,
      languageCode, promptText, disableCoverNote = false, fileFormats = [],
      skipDuplicateCheck = false, cancellationToken,
    } = options;
    const videoId = extractVideoId(url);
    if (!skipDuplicateCheck && createNewFile && this.settings.checkForDuplicates) {
      if (videoId) {
        const existingNote = this.findDuplicateNote(videoId);
        if (existingNote) {
          new DuplicateNoteErrorModal(this.app, existingNote).open();
          return;
        }
      }
    }

    // Mark this video as being processed
    if (videoId) {
      this.processingVideoIds.add(videoId);
    }

    const fetchingNotice = new Notice(
      "Fetching transcript from YouTube...",
      0,
    );
    // Android/iOS lock the screen mid-fetch otherwise, which suspends Obsidian
    // and can break the network request or chunked LLM processing.
    const wakeLock =
      Platform.isMobile && (this.settings.preventMobileScreenLock ?? true)
        ? await requestWakeLock()
        : null;
    try {
      // Use provided language code, or fall back to preferred languages setting, or null for auto-select
      // Note: preferredLanguage can be a comma-separated list, which will be handled in getYouTubeTranscript
      const languageToUse = languageCode !== null 
        ? languageCode 
        : (this.settings.preferredLanguage && this.settings.preferredLanguage.trim() !== "" 
            ? this.settings.preferredLanguage 
            : null);

      // SRT uses raw timing data — LLM processing would destroy cue boundaries
      // Only use LLM if explicitly enabled, provider has a key, and format is not SRT
      const effectiveLLMProvider = (useLLM && this.hasProviderKey(llmProvider) && fileFormat !== "srt") ? llmProvider : null;
      const effectiveSettings = { ...this.settings, prompt: promptText };

      const result = await getYouTubeTranscript(
        this.app,
        url,
        generateSummary,
        effectiveLLMProvider,
        effectiveSettings,
        (status: string | null) => {
          if (status === null) {
            fetchingNotice.hide();
          } else {
            fetchingNotice.setMessage(status);
          }
        },
        RetryConfirmationModal,
        languageToUse,
        cancellationToken,
      );

      const { transcript, title, summary, channelName, videoDetails, segments } = result;

      if (!transcript || transcript.trim().length === 0) {
        throw new Error("Transcript is empty");
      }

      // Checkpoint: stop before writing anything if Cancel was clicked while the
      // fetch/LLM work above was in flight.
      throwIfCancelled(cancellationToken);

      // Normalize the URL to watch format
      const normalizedUrl = videoId
        ? `https://www.youtube.com/watch?v=${videoId}`
        : url;

      if (createNewFile) {
        const activeFile = this.app.workspace.getActiveFile();
        // Only require active file if no directory is selected and we can't derive one from location settings
        const hasCoverNoteDirectory =
          (fileFormat === "pdf" || fileFormat === "srt") &&
          !disableCoverNote &&
          this.settings.createCoverNote &&
          !!this.settings.coverNoteLocation?.trim();
        if (!activeFile && !selectedDirectory && !hasCoverNoteDirectory) {
          throw new Error(
            "Please open a file first to determine the directory, or set a default directory in settings",
          );
        }

        await this.createTranscriptFile({
          activeFile: activeFile || null,
          videoTitle: title,
          transcript,
          videoUrl: normalizedUrl,
          summary,
          includeVideoUrl,
          selectedDirectory,
          channelName,
          tagWithChannelName,
          fileFormat,
          videoDetails,
          segments,
          disableCoverNote,
          fileFormats,
        });
        const formatNotice = fileFormat === "pdf"
          ? `PDF file created successfully! (${transcript.length} characters)`
          : fileFormat === "srt"
          ? `SRT file created successfully! (${segments.length} cues)`
          : `Transcript file created successfully! (${transcript.length} characters)`;
        new Notice(formatNotice);
      } else {
        // PDF and SRT formats cannot be inserted into existing files, must create new file
        if (fileFormat === "pdf") {
          new Notice("PDF format requires creating a new file. Please enable 'create new Markdown file' in settings or use the modal to create a PDF.", 10000);
          return;
        }
        if (fileFormat === "srt") {
          new Notice("SRT format requires creating a new file. Please enable 'create new Markdown file' in settings or use the modal to create an SRT file.", 10000);
          return;
        }

        const activeView =
          this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView) {
          new Notice("Please open a Markdown file first", 10000);
          return;
        }

        this.insertTranscript(
          activeView,
          transcript,
          title,
          normalizedUrl,
          summary,
          includeVideoUrl,
          channelName,
          tagWithChannelName,
        );
        new Notice(
          `Transcript fetched successfully! (${transcript.length} characters)`,
        );
      }
    } catch (error: unknown) {
      // If user cancelled, don't show an error - just silently abort
      if (error instanceof UserCancelledError) {
        fetchingNotice.hide();
        return;
      }
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      new TranscriptFetchErrorModal(this.app, errorMessage).open();
      console.error("Transcript fetch error:", error);
    } finally {
      fetchingNotice.hide();
      await releaseWakeLock(wakeLock);
      // Remove this video from processing set when done (success or error)
      if (videoId) {
        this.processingVideoIds.delete(videoId);
      }
    }
  }

  async createTranscriptFile(options: TranscriptFileOptions) {
    const {
      activeFile, videoTitle, transcript, videoUrl, summary, includeVideoUrl,
      selectedDirectory, channelName, tagWithChannelName, fileFormat,
      videoDetails, segments = [], disableCoverNote = false, fileFormats = [],
    } = options;
    // Apply file name template based on format
    let baseSanitizedTitle: string;
    if (fileFormat === "srt") {
      const srtNameTemplate = this.settings.defaultSrtFileName || "{VideoName}";
      let srtName = replaceTemplateVariables(srtNameTemplate, { videoTitle, channelName });
      srtName = srtName.replace(/\s+/g, " ").trim();
      baseSanitizedTitle = sanitizeFilename(srtName || videoTitle);
    } else {
      const noteNameTemplate = this.settings.defaultNoteName || "{VideoName}";
      let noteName = replaceTemplateVariables(noteNameTemplate, { videoTitle, channelName });
      // Clean up any empty segments from missing channel name
      noteName = noteName.replace(/\s+/g, " ").trim();
      baseSanitizedTitle = sanitizeFilename(noteName || videoTitle);
    }

    // Determine which directory to use
    let directory: string;
    const shouldNestUnderCoverNote = (fileFormat === "pdf" || fileFormat === "srt") &&
      !disableCoverNote &&
      this.settings.createCoverNote;

    if (shouldNestUnderCoverNote) {
      // Nest PDF and SRT files under cover note location
      const baseDirectory = selectedDirectory !== null
        ? selectedDirectory
        : (activeFile ? activeFile.path.substring(0, activeFile.path.lastIndexOf("/")) : "");

      let coverNoteDirectory = this.settings.coverNoteLocation || "";

      if (coverNoteDirectory) {
        coverNoteDirectory = replaceTemplateVariables(coverNoteDirectory, { videoTitle, channelName });
        coverNoteDirectory = coverNoteDirectory.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
      } else {
        coverNoteDirectory = baseDirectory;
      }

      const attachmentFolder = this.settings.attachmentFolder?.trim()
        .replace(/[/\\]+/g, "").trim() || baseSanitizedTitle;
      if (coverNoteDirectory && coverNoteDirectory.trim() !== "") {
        directory = `${coverNoteDirectory}/${attachmentFolder}`;
      } else {
        directory = attachmentFolder;
      }
    } else if (selectedDirectory !== null) {
      directory = selectedDirectory;
    } else if (activeFile) {
      const lastSlashIndex = activeFile.path.lastIndexOf("/");
      directory = lastSlashIndex >= 0
        ? activeFile.path.substring(0, lastSlashIndex)
        : ""; // File is in root
    } else {
      throw new Error(
        "Cannot determine directory: no active file and no directory specified"
      );
    }

    // Determine file extension based on format
    const handler = getFormatHandler(fileFormat);
    const fileExtension = handler.extension;

    // Ensure directory exists (create if it doesn't)
    // This is done AFTER determining the final directory (including nesting logic)
    if (directory && directory.trim() !== "") {
      const dirFile = this.app.vault.getAbstractFileByPath(directory);
      if (!dirFile || !(dirFile instanceof TFolder)) {
        // Create the directory if it doesn't exist or if it exists as a file
        try {
          await this.app.vault.createFolder(directory);
        } catch (error) {
          // Check if the folder already exists - if so, ignore the error
          const exists = this.app.vault.getAbstractFileByPath(directory);
          if (!exists || !(exists instanceof TFolder)) {
            throw new Error(
              `Failed to create directory ${directory}: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
          }
        }
      }
    }

    // Find an available path by checking if file exists (using getAbstractFileByPath which is synchronous)
    let newFilePath = directory
      ? `${directory}/${baseSanitizedTitle}.${fileExtension}`
      : `${baseSanitizedTitle}.${fileExtension}`;
    let counter = 1;
    while (this.app.vault.getAbstractFileByPath(newFilePath)) {
      const baseName = directory
        ? `${directory}/${baseSanitizedTitle}`
        : baseSanitizedTitle;
      newFilePath = `${baseName} (${counter}).${fileExtension}`;
      counter++;
    }

    // Build file content with URL, summary, and transcript
    const parts: string[] = [];

    // Add frontmatter with videoDetails if available
    if (videoDetails) {
      const frontmatterLines = buildFrontmatterLines(
        {
          title: videoTitle,
          url: videoUrl,
          videoId: videoDetails.videoId,
          channel: videoDetails.author,
          channelId: videoDetails.channelId,
          channelUrl: videoDetails.channelId
            ? `https://www.youtube.com/channel/${videoDetails.channelId}`
            : undefined,
          duration: videoDetails.lengthSeconds,
          views: videoDetails.viewCount,
          published: videoDetails.publishDate,
          description: videoDetails.description,
          isLive: videoDetails.isLiveContent,
          isPrivate: videoDetails.isPrivate,
          isUnlisted: videoDetails.isUnlisted,
        },
        this.settings.frontmatterFields,
      );
      if (frontmatterLines.length > 0) {
        parts.push(frontmatterLines.join("\n"));
      }
    }

    // Add channel tag if enabled and channel name is available
    if (tagWithChannelName && channelName) {
      const sanitizedTag = sanitizeTagName(channelName);
      if (sanitizedTag) {
        parts.push(`#${sanitizedTag}`);
      }
    }

    if (includeVideoUrl) {
      parts.push(`![${videoTitle}](${videoUrl})`);
    }

    parts.push(sanitizeExternalMarkdown(transcript));

    const markdownContent = parts.join("\n\n");

    // For SRT, generate cue content from raw segments (ignore markdownContent)
    const formatOptions = {
      srt: {
        readingSpeedWpm: this.settings.srtUseReadingSpeed ? this.settings.srtReadingSpeedWpm : undefined,
      },
    };
    try {
      await handler.createFile(this.app, newFilePath, markdownContent, segments, formatOptions);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      if (errorMessage.includes("already exists") || errorMessage.includes("file exists")) {
        // Race condition: resolve next available path and retry once
        const baseName = directory
          ? `${directory}/${baseSanitizedTitle}`
          : baseSanitizedTitle;
        while (this.app.vault.getAbstractFileByPath(newFilePath)) {
          newFilePath = `${baseName} (${counter}).${fileExtension}`;
          counter++;
        }
        await handler.createFile(this.app, newFilePath, markdownContent, segments, formatOptions);
      } else {
        throw error;
      }
    }

    // Create cover note for PDF or SRT if enabled.
    // Skip SRT cover note when PDF is also being generated — the PDF's cover note already
    // includes a computed {SrtLink}, and the SRT run would overwrite it with {PdfLink} empty.
    const shouldCreateCoverNote =
      (fileFormat === "pdf" || (fileFormat === "srt" && !fileFormats.includes("pdf"))) &&
      !disableCoverNote &&
      this.settings.createCoverNote;
    if (shouldCreateCoverNote) {
      // Determine which file paths to pass based on format being created
      let attachmentFilePath = newFilePath;
      let srtFilePath: string | null = null;

      // When both PDF and SRT are generated, the PDF iteration already creates the
      // cover note with correct {PdfLink} and {SrtLink}. Skip the SRT iteration to
      // avoid overwriting that cover note with an empty {PdfLink}.
      const pdfAlsoInFormats =
        fileFormats.includes("pdf") || this.settings.fileFormats?.includes("pdf");

      if (fileFormat === "srt" && pdfAlsoInFormats) {
        // PDF cover note already handles both links — nothing to do here
      } else if (fileFormat === "srt") {
        // SRT-only: attachmentFilePath is the SRT file, don't pass srtFilePath separately
        attachmentFilePath = newFilePath;
        srtFilePath = null;

        await this.createCoverNote(
          attachmentFilePath,
          videoTitle,
          videoUrl,
          summary,
          channelName,
          tagWithChannelName,
          videoDetails,
          srtFilePath,
        );
      } else if (fileFormat === "pdf") {
        if (fileFormats.includes("srt") || this.settings.fileFormats?.includes("srt")) {
          // When creating PDF, compute where the SRT will be created (if SRT is enabled)
          const srtNameTemplate = this.settings.defaultSrtFileName || "{VideoName}";
          let srtName = replaceTemplateVariables(srtNameTemplate, { videoTitle, channelName });
          srtName = srtName.replace(/\s+/g, " ").trim();
          const srtBaseName = sanitizeFilename(srtName || videoTitle);

          // Compute SRT directory using same nesting logic as createTranscriptFile
          let srtDir: string;
          const baseDirectory = selectedDirectory !== null
            ? selectedDirectory
            : (activeFile ? activeFile.path.substring(0, activeFile.path.lastIndexOf("/")) : "");

          let coverNoteDirectory = this.settings.coverNoteLocation || "";
          if (coverNoteDirectory) {
            coverNoteDirectory = replaceTemplateVariables(coverNoteDirectory, { videoTitle, channelName });
            coverNoteDirectory = coverNoteDirectory.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
          } else {
            coverNoteDirectory = baseDirectory;
          }

          const attachmentFolder = this.settings.attachmentFolder?.trim()
            .replace(/[/\\]+/g, "").trim() || sanitizeFilename(videoTitle);
          if (coverNoteDirectory && coverNoteDirectory.trim() !== "") {
            srtDir = `${coverNoteDirectory}/${attachmentFolder}`;
          } else {
            srtDir = attachmentFolder;
          }

          srtFilePath = srtDir ? `${srtDir}/${srtBaseName}.srt` : `${srtBaseName}.srt`;
        }

        await this.createCoverNote(
          attachmentFilePath,
          videoTitle,
          videoUrl,
          summary,
          channelName,
          tagWithChannelName,
          videoDetails,
          srtFilePath,
        );
      }
    }

    // Open the file (only for markdown files, PDFs will open in system viewer)
    await handler.postCreate(this.app, newFilePath);
  }

  /**
   * Calculates the cover note directory based on settings and template variables
   * @param attachmentFilePath The path to the attachment file (PDF or SRT, used as fallback if location is empty)
   * @param videoTitle The video title (for {VideoName} template variable)
   * @param channelName The channel name (for {ChannelName} template variable, can be null)
   * @returns The calculated cover note directory path
   */
  private calculateCoverNoteDirectory(
    pdfFilePath: string,
    videoTitle: string,
    channelName: string | null,
  ): string {
    // Process template variables in cover note location
    let coverNoteLocation = this.settings.coverNoteLocation || "";

    // Replace template variables
    coverNoteLocation = replaceTemplateVariables(coverNoteLocation, { videoTitle, channelName });

    // Clean up any double slashes or trailing slashes
    coverNoteLocation = coverNoteLocation.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");

    // Determine cover note directory
    if (coverNoteLocation && coverNoteLocation.trim() !== "") {
      // Use the specified cover note location
      return coverNoteLocation;
    } else {
      // When cover note location is empty, use the attachment file's directory
      // If nesting is enabled (createCoverNote), the file is in a nested subfolder,
      // so we need the parent directory for the cover note
      const attachmentDir = pdfFilePath.substring(0, pdfFilePath.lastIndexOf("/"));

      if (this.settings.createCoverNote) {
        // File is nested - use parent directory for cover note
        // e.g., PDF at "Attachments/VideoTitle/video.pdf" -> cover note dir is "Attachments"
        const parentDir = attachmentDir.substring(0, attachmentDir.lastIndexOf("/"));
        return parentDir || ""; // Return empty string if file is in root (no parent)
      } else {
        // File is not nested - use its directory directly
        return attachmentDir || "";
      }
    }
  }

  async createCoverNote(
    attachmentFilePath: string | null,
    videoTitle: string,
    videoUrl: string,
    summary: string | null,
    channelName: string | null,
    tagWithChannelName: boolean,
    videoDetails: VideoDetails | null,
    srtFilePath: string | null = null,
  ) {
    // Calculate cover note directory using the attachment file path for fallback
    const pdfFilePath = attachmentFilePath?.endsWith(".srt") ? undefined : attachmentFilePath;
    let coverNoteDirectory = this.calculateCoverNoteDirectory(
      attachmentFilePath || "",
      videoTitle,
      channelName,
    );

    // Ensure cover note directory exists (only if not root directory)
    if (coverNoteDirectory && coverNoteDirectory.trim() !== "") {
      const dirFile = this.app.vault.getAbstractFileByPath(coverNoteDirectory);
      if (!dirFile || !(dirFile instanceof TFolder)) {
        try {
          await this.app.vault.createFolder(coverNoteDirectory);
        } catch (error) {
          // If folder creation fails, fall back to attachment file's directory
          const attachmentDir = attachmentFilePath?.substring(0, attachmentFilePath.lastIndexOf("/"));
          coverNoteDirectory = attachmentDir || "";
          console.warn(
            `Failed to create cover note directory, using attachment directory:`,
            error,
          );
        }
      }
    }

    // Use absolute path from vault root for links (Obsidian supports this)
    // Only set pdfLinkPath if the attachment file is actually a PDF
    const pdfLinkPath = pdfFilePath ? normalizeVaultPath(pdfFilePath) : "";

    // Compute SRT link path: use either the explicit srtFilePath or the attachment file if it's an SRT
    let srtLinkPath: string | null = null;
    if (srtFilePath) {
      srtLinkPath = normalizeVaultPath(srtFilePath);
    } else if (attachmentFilePath?.endsWith(".srt")) {
      // If no explicit srtFilePath but attachment is an SRT file, use it as the SRT link
      srtLinkPath = normalizeVaultPath(attachmentFilePath);
    }

    // Build cover note content - use template if specified, otherwise use default
    let coverNoteContent: string;

    if (this.settings.coverNoteTemplate && this.settings.coverNoteTemplate.trim() !== "") {
      // Use template file
      try {
        const templateFile = this.app.vault.getAbstractFileByPath(this.settings.coverNoteTemplate);
        if (templateFile && templateFile instanceof TFile) {
          const templateContent = await this.app.vault.read(templateFile);
          
          // Replace template variables
          let processedContent = templateContent;
          
          // Replace {ChannelName}
          if (channelName) {
            const sanitizedChannelName = sanitizeFilename(channelName);
            processedContent = processedContent.replace(/{ChannelName}/g, sanitizedChannelName);
          } else {
            processedContent = processedContent.replace(/{ChannelName}/g, "");
          }
          
          // Replace {VideoName}
          const sanitizedVideoName = sanitizeFilename(videoTitle);
          processedContent = processedContent.replace(/{VideoName}/g, sanitizedVideoName);
          
          // Replace {VideoUrl}
          processedContent = processedContent.replace(/{VideoUrl}/g, videoUrl);
          
          // Replace {Summary}
          const summaryText = summary || "";
          processedContent = processedContent.replace(/{Summary}/g, summaryText);
          
          // Replace {PdfLink}
          processedContent = processedContent.replace(/{PdfLink}/g, pdfLinkPath);

          // Replace {SrtLink}
          processedContent = processedContent.replace(/{SrtLink}/g, srtLinkPath ?? "");

          // Replace {PdfDirectory} with full path of PDF's directory (excluding filename)
          const pdfDirPath = pdfFilePath ? pdfFilePath.substring(0, pdfFilePath.lastIndexOf("/")) : "";
          const pdfDirectory = pdfDirPath || "";
          processedContent = processedContent.replace(/{PdfDirectory}/g, pdfDirectory);

          // Replace videoDetails variables
          if (videoDetails) {
            processedContent = this.replaceVideoDetailsVariables(processedContent, videoDetails);
          }
          
          coverNoteContent = processedContent;
        } else {
          // Template file not found, use default
          console.warn(`Template file not found: ${this.settings.coverNoteTemplate}, using default template`);
          coverNoteContent = this.buildDefaultCoverNoteContent(
            videoTitle,
            videoUrl,
            summary,
            channelName,
            tagWithChannelName,
            pdfLinkPath,
            srtLinkPath,
          );
        }
      } catch (error) {
        // Error reading template, use default
        console.error(`Error reading template file: ${error}`);
        new Notice(`Error reading template file: ${error instanceof Error ? error.message : "Unknown error"}`, 10000);
        coverNoteContent = this.buildDefaultCoverNoteContent(
          videoTitle,
          videoUrl,
          summary,
          channelName,
          tagWithChannelName,
          pdfLinkPath,
          srtLinkPath,
        );
      }
    } else {
      // Use default template
      coverNoteContent = this.buildDefaultCoverNoteContent(
        videoTitle,
        videoUrl,
        summary,
        channelName,
        tagWithChannelName,
        pdfLinkPath,
        srtLinkPath,
      );
    }

    // Create cover note file - use template if specified, otherwise use video title
    const coverNoteNameTemplate = this.settings.defaultCoverNoteName || "{VideoName}";
    let coverNoteName = replaceTemplateVariables(coverNoteNameTemplate, { videoTitle, channelName });
    coverNoteName = coverNoteName.replace(/\s+/g, " ").trim();
    const sanitizedCoverNoteName = sanitizeFilename(coverNoteName || videoTitle);

    const coverNoteFileName = `${sanitizedCoverNoteName}.md`;
    const coverNotePath = coverNoteDirectory
      ? `${coverNoteDirectory}/${coverNoteFileName}`
      : coverNoteFileName;

    // Check if cover note already exists - if so, update it (avoid duplicates)
    const finalCoverNotePath = coverNotePath;
    const existingCoverNote = this.app.vault.getAbstractFileByPath(coverNotePath);

    try {
      if (existingCoverNote && existingCoverNote instanceof TFile) {
        // Cover note already exists - update it with the new content (which includes paths to all formats)
        await this.app.vault.modify(existingCoverNote, coverNoteContent);
        new Notice(`Cover note updated: ${coverNotePath}`);
        // Open the updated cover note
        await this.app.workspace.getLeaf(false).openFile(existingCoverNote);
      } else {
        // Cover note doesn't exist - create it
        const createdCoverNote = await this.app.vault.create(finalCoverNotePath, coverNoteContent);
        new Notice(`Cover note created: ${finalCoverNotePath}`);
        // Open the cover note
        await this.app.workspace.getLeaf(false).openFile(createdCoverNote);
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      console.error("Error creating cover note:", error);
      new Notice(`Error creating cover note: ${errorMessage}`, 10000);
    }
  }

  private buildDefaultCoverNoteContent(
    videoTitle: string,
    videoUrl: string,
    summary: string | null,
    channelName: string | null,
    tagWithChannelName: boolean,
    pdfLinkPath: string,
    srtLinkPath: string | null = null,
  ): string {
    const coverNoteParts: string[] = [];

    // Add channel tag if enabled and channel name is available
    if (tagWithChannelName && channelName) {
      const sanitizedTag = sanitizeTagName(channelName);
      if (sanitizedTag) {
        coverNoteParts.push(`#${sanitizedTag}`);
      }
    }

    // Add video URL if available
    coverNoteParts.push(`![${videoTitle}](${videoUrl})`);

    // Add link to PDF (using absolute path from vault root)
    coverNoteParts.push(`[[${pdfLinkPath}|View PDF Transcript]]`);

    // Add link to SRT if available
    if (srtLinkPath) {
      coverNoteParts.push(`[[${srtLinkPath}|View SRT Transcript]]`);
    }

    // Add summary if available
    if (summary) {
      coverNoteParts.push(`## Summary\n\n${summary}`);
    }

    return coverNoteParts.join("\n\n");
  }

  /**
   * Replaces videoDetails variables in template content
   * Supports {VideoDetails.*} syntax for any field in videoDetails
   */
  private replaceVideoDetailsVariables(
    content: string,
    videoDetails: VideoDetails,
  ): string {
    let processedContent = content;

    // Replace common videoDetails fields with specific variable names
    const commonFields: Record<string, string> = {
      VideoId: videoDetails.videoId || "",
      LengthSeconds: videoDetails.lengthSeconds || "",
      ViewCount: videoDetails.viewCount || "",
      PublishDate: videoDetails.publishDate || "",
      Description: sanitizeExternalMarkdown(videoDetails.description || videoDetails.shortDescription || ""),
      ChannelId: videoDetails.channelId || "",
      ChannelUrl: videoDetails.channelId
        ? `https://www.youtube.com/channel/${videoDetails.channelId}`
        : "",
      IsLive: videoDetails.isLiveContent ? "true" : "false",
      IsPrivate: videoDetails.isPrivate ? "true" : "false",
      IsUnlisted: videoDetails.isUnlisted ? "true" : "false",
    };

    // Replace common field variables
    for (const [key, value] of Object.entries(commonFields)) {
      const regex = new RegExp(`\\{${key}\\}`, "g");
      processedContent = processedContent.replace(regex, String(value));
    }

    // Replace {VideoDetails.*} pattern for any field
    const videoDetailsRegex = /\{VideoDetails\.([^}]+)\}/g;
    processedContent = processedContent.replace(
      videoDetailsRegex,
      (_match, fieldPath) => {
        const value = this.getNestedValue(videoDetails, fieldPath as string);
        if (value === undefined || value === null) return "";
        if (typeof value === "object") {
          return JSON.stringify(value);
        }
        if (typeof value === "number" || typeof value === "boolean") {
          return String(value);
        }
        return JSON.stringify(value);
      },
    );

    return processedContent;
  }

  /**
   * Gets a nested value from an object using dot notation
   */
  private getNestedValue(obj: unknown, path: string): unknown {
    const parts = path.split(".");
    let current: unknown = obj;
    for (const part of parts) {
      if (
        current &&
        typeof current === "object" &&
        part in current
      ) {
        current = (current as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return current;
  }

  insertTranscript(
    view: MarkdownView,
    transcript: string,
    videoTitle: string,
    videoUrl: string,
    _summary: string | null,
    includeVideoUrl: boolean,
    channelName: string | null,
    tagWithChannelName: boolean,
  ) {
    try {
      const editor = view.editor;
      if (!editor) {
        console.error("Editor not available");
        new Notice("The editor is not available", 10000);
        return;
      }

      const cursor = editor.getCursor();

      const parts: string[] = [];

      // Add channel tag if enabled and channel name is available
      if (tagWithChannelName && channelName) {
        const sanitizedTag = sanitizeTagName(channelName);
        if (sanitizedTag) {
          parts.push(`#${sanitizedTag}`);
        }
      }

      if (includeVideoUrl) {
        parts.push(`![${videoTitle}](${videoUrl})`);
      }

      parts.push(transcript);

      const contentToInsert = parts.join("\n\n");

      editor.replaceRange(contentToInsert, cursor);

      const lines = contentToInsert.split("\n");
      const newCursor = {
        line: cursor.line + lines.length,
        ch:
          lines.length > 1
            ? lines[lines.length - 1].length
            : cursor.ch + contentToInsert.length,
      };
      editor.setCursor(newCursor);
    } catch (error) {
      console.error("Error inserting transcript:", error);
      new Notice(
        `Error inserting transcript: ${error instanceof Error ? error.message : "Unknown error"}`,
        10000,
      );
    }
  }
}

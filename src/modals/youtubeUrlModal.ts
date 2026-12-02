import { App, Modal, TextComponent, MarkdownView, Notice } from "obsidian";
import type { TFile } from "obsidian";
import type { LLMProvider, YouTubeTranscriptPluginSettings, CaptionTrack, SavedPrompt, CancellationToken } from "../types";
import { extractVideoId, stripTrackingParams } from "../utils";
import { getAvailableLanguages } from "../youtube";
import { getPromptOptions, resolvePromptOption, isPromptDirty } from "../prompts";
import { requestUrl } from "obsidian";

export interface YouTubeUrlModalCallbacks {
  hasProviderKey: (provider: LLMProvider) => boolean;
  saveNewPrompt: (name: string, body: string) => Promise<SavedPrompt>;
  findDuplicateNote: (videoId: string) => TFile | null;
}

export interface YouTubeUrlModalSubmitResult {
  url: string;
  createNewFile: boolean;
  includeVideoUrl: boolean;
  generateSummary: boolean;
  useLLM: boolean;
  llmProvider: LLMProvider;
  selectedDirectory: string | null;
  tagWithChannelName: boolean;
  fileFormats: ("markdown" | "pdf" | "srt")[];
  languageCode: string | null;
  promptText: string;
  selectedPromptId: string;
  /** Set by this modal's Cancel button once submission has started. */
  cancellationToken: CancellationToken;
}

export class YouTubeUrlModal extends Modal {
  onSubmit: (result: YouTubeUrlModalSubmitResult) => void | Promise<void>;
  settings: YouTubeTranscriptPluginSettings;
  callbacks: YouTubeUrlModalCallbacks;

  constructor(
    app: App,
    settings: YouTubeTranscriptPluginSettings,
    callbacks: YouTubeUrlModalCallbacks,
    onSubmit: (result: YouTubeUrlModalSubmitResult) => void | Promise<void>,
  ) {
    super(app);
    this.settings = settings;
    this.callbacks = callbacks;
    this.onSubmit = onSubmit;
  }

  async onOpen() {
    const { contentEl } = this;

    contentEl.createEl("h2", { text: "Enter YouTube URL" });

    const textComponent = new TextComponent(contentEl);
    textComponent.setPlaceholder("https://www.youtube.com/watch?v=... or video ID");
    textComponent.inputEl.addClass("youtube-transcript-full-width");
    textComponent.inputEl.addClass("youtube-transcript-url-input");
    const input = textComponent.inputEl;

    // Warns about an existing note for this video before the user fills in the
    // rest of the form, rather than letting them discover it only after pressing
    // "Fetch transcript" (see DuplicateNoteErrorModal, which still guards createTranscriptFile
    // itself as a safety net).
    const duplicateWarningEl = contentEl.createDiv({
      attr: { style: "margin-bottom: 1em; color: var(--text-warning);" },
    });
    duplicateWarningEl.hide();

    // Add language selector
    const languageContainer = contentEl.createDiv({
      attr: { style: "margin-bottom: 1em;" },
    });
    languageContainer.createEl("label", {
      text: "Transcript language:",
      attr: {
        style: "margin-right: 0.5em;",
      },
    });
    const languageDropdown = languageContainer.createEl("select", {
      attr: {
        id: "language-dropdown",
        style: "flex: 1; min-width: 200px;",
      },
    });
    languageDropdown.add(new Option("Auto (prefer English)", ""));

    let availableLanguages: CaptionTrack[] = [];
    let apiKey: string | null = null;

    // Function to fetch and populate languages
    const fetchLanguages = async () => {
      const url = input.value.trim();
      const videoId = extractVideoId(url);

      if (!videoId) {
        // Clear language dropdown if URL is invalid
        while (languageDropdown.options.length > 1) {
          languageDropdown.remove(1);
        }
        availableLanguages = [];
        return;
      }

      // Show loading state
      const loadingOption = languageDropdown.querySelector('option[value="__loading__"]');
      if (!loadingOption) {
        const loadingOpt = new Option("Loading languages...", "__loading__");
        loadingOpt.disabled = true;
        languageDropdown.add(loadingOpt);
      }

      try {
        // Fetch the watch page to get API key
        const watchPageUrl = `https://www.youtube.com/watch?v=${videoId}`;
        const watchPageResponse = await requestUrl({
          url: watchPageUrl,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
          },
        });

        if (watchPageResponse.status >= 200 && watchPageResponse.status < 300) {
          const pageHtml = watchPageResponse.text;
          const apiKeyMatch = pageHtml.match(
            /"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/,
          );

          if (apiKeyMatch && apiKeyMatch[1]) {
            apiKey = apiKeyMatch[1];
            try {
              availableLanguages = await getAvailableLanguages(videoId, apiKey);
            } catch (langError) {
              console.error("Error fetching available languages:", langError);
              // Keep existing options if fetch fails
              return;
            }

            // Clear existing options except "Auto" (and remove loading if present)
            while (languageDropdown.options.length > 1) {
              const option = languageDropdown.options[1];
              if (option.value !== "__loading__") {
                languageDropdown.remove(1);
              } else {
                languageDropdown.remove(1);
                break; // Remove loading and continue
              }
            }

            // Remove loading indicator
            const loadingOption = languageDropdown.querySelector('option[value="__loading__"]');
            if (loadingOption) {
              loadingOption.remove();
            }

            // If no languages found, something went wrong
            if (availableLanguages.length === 0) {
              console.warn("No languages found for video:", videoId);
              return;
            }

            // Add language options
            const languageNames: Record<string, string> = {
              en: "English",
              es: "Spanish",
              fr: "French",
              de: "German",
              it: "Italian",
              pt: "Portuguese",
              ru: "Russian",
              ja: "Japanese",
              ko: "Korean",
              zh: "Chinese",
              ar: "Arabic",
              hi: "Hindi",
              nl: "Dutch",
              pl: "Polish",
              tr: "Turkish",
              no: "Norwegian",
              sv: "Swedish",
              da: "Danish",
              fi: "Finnish",
              cs: "Czech",
              hu: "Hungarian",
              ro: "Romanian",
              uk: "Ukrainian",
              vi: "Vietnamese",
              th: "Thai",
              id: "Indonesian",
              ms: "Malay",
              he: "Hebrew",
              el: "Greek",
              bg: "Bulgarian",
              hr: "Croatian",
              sk: "Slovak",
              sl: "Slovenian",
            };

            availableLanguages.forEach((track) => {
              const langCode = track.languageCode;
              const langName = languageNames[langCode] || langCode.toUpperCase();
              const option = new Option(`${langName} (${langCode})`, langCode);
              languageDropdown.add(option);
            });

            // Set to first preferred language if set and available
            if (this.settings.preferredLanguage && this.settings.preferredLanguage.trim() !== "") {
              // Parse comma-separated list and find first available
              const preferredLanguages = this.settings.preferredLanguage
                .split(",")
                .map((lang) => lang.trim().toLowerCase())
                .filter((lang) => lang.length > 0);

              for (const preferredLang of preferredLanguages) {
                const preferredOption = Array.from(languageDropdown.options).find(
                  (opt) => opt.value === preferredLang,
                );
                if (preferredOption) {
                  languageDropdown.value = preferredLang;
                  break; // Use first available preferred language
                }
              }
            }
          }
        }
      } catch (error) {
        // Remove loading indicator on error
        const loadingOption = languageDropdown.querySelector('option[value="__loading__"]');
        if (loadingOption) {
          loadingOption.remove();
        }
        // Silently fail - languages will default to auto-select
        console.error("Failed to fetch available languages:", error);
        // Keep the dropdown with just "Auto" option if fetch fails
      }
    };

    // Local vault lookup is synchronous and cheap, so this runs immediately on every
    // keystroke rather than sharing the network-bound language-fetch debounce.
    let hasDuplicate = false;
    let submitButtonEl: HTMLButtonElement | null = null;
    let isSubmitting = false;
    // Shared with the onSubmit callback so Cancel can stop work already in
    // flight; onSubmit swallows UserCancelledError, so the token (not an
    // exception) is how it learns the user asked to stop.
    const cancellationToken: CancellationToken = { cancelled: false };
    // Not yet created when this runs for a prefilled URL — falls back to the setting
    // it will be initialized from, so behavior doesn't change once it exists.
    let createNewFileCheckboxEl: HTMLInputElement | null = null;
    const updateDuplicateWarning = () => {
      duplicateWarningEl.empty();
      duplicateWarningEl.hide();
      hasDuplicate = false;

      // Matches the main.ts guard: the duplicate check only matters when a new
      // file would actually be created — inserting into the current note always
      // proceeds regardless of existing notes for the same video.
      const wouldCreateNewFile = createNewFileCheckboxEl
        ? createNewFileCheckboxEl.checked
        : this.settings.createNewFile;

      if (wouldCreateNewFile && this.settings.checkForDuplicates) {
        const videoId = extractVideoId(input.value.trim());
        const existingNote = videoId ? this.callbacks.findDuplicateNote(videoId) : null;
        if (existingNote) {
          hasDuplicate = true;
          duplicateWarningEl.show();
          duplicateWarningEl.createSpan({ text: "A transcript for this video already exists: " });
          const link = duplicateWarningEl.createEl("a", {
            text: existingNote.path.replace(/\.md$/, ""),
            href: "#",
          });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.app.workspace.getLeaf(false).openFile(existingNote);
          });
        }
      }

      if (submitButtonEl && !isSubmitting) {
        submitButtonEl.disabled = hasDuplicate;
      }
    };

    // Fetch languages when URL changes (debounced)
    let fetchTimeout: number | null = null;
    input.addEventListener("input", () => {
      if (fetchTimeout) {
        window.clearTimeout(fetchTimeout);
      }
      fetchTimeout = window.setTimeout(() => {
        fetchLanguages().catch((error) => {
          // Error is already handled in fetchLanguages, but we need to catch
          // to prevent unhandled promise rejection
          console.debug("Language fetch error (already handled):", error);
        });
      }, 500); // Wait 500ms after user stops typing
      updateDuplicateWarning();
    });

    // Drop tracking parameters (si, feature, utm_*, ...) from pasted and prefilled YouTube URLs
    const cleanUrl = (text: string): string =>
      (this.settings.removeTrackingParams ?? true) ? stripTrackingParams(text) : text;

    input.addEventListener("paste", (event: ClipboardEvent) => {
      if (!(this.settings.removeTrackingParams ?? true)) {
        return;
      }
      const pastedUrl = stripTrackingParams(event.clipboardData?.getData("text/plain").trim() ?? "");
      if (!pastedUrl || !extractVideoId(pastedUrl)) {
        return;
      }
      event.preventDefault();
      input.setRangeText(
        pastedUrl,
        input.selectionStart ?? input.value.length,
        input.selectionEnd ?? input.value.length,
        "end",
      );
      input.dispatchEvent(new Event("input"));
    });

    // Check for YouTube URL: first from editor selection, then from clipboard
    // This happens after language dropdown is set up so fetchLanguages can be called
    let prefilledUrl = false;

    // Try to get URL from editor selection first (useful on mobile)
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.editor) {
      const selectedUrl = cleanUrl(activeView.editor.getSelection().trim());
      if (selectedUrl && extractVideoId(selectedUrl)) {
        input.value = selectedUrl;
        input.select();
        prefilledUrl = true;
      }
    }

    // If no selection, try clipboard (only when clipboard access is permitted)
    if (!prefilledUrl && (this.settings.allowClipboardAccess ?? true)) {
      try {
        const clipboardUrl = cleanUrl((await navigator.clipboard.readText()).trim());
        if (clipboardUrl && extractVideoId(clipboardUrl)) {
          input.value = clipboardUrl;
          // Select the text so user can easily replace it if needed
          input.select();
          prefilledUrl = true;
        }
      } catch (error) {
        // Clipboard access may fail due to permissions or other reasons
        // Silently ignore and continue without prefilling
        console.debug("Could not read clipboard:", error);
      }
    }

    // Fetch languages if URL was prefilled from clipboard
    // Use a small delay to ensure the modal is fully rendered
    if (prefilledUrl) {
      window.setTimeout(() => {
        fetchLanguages().catch((error) => {
          // Error is already handled in fetchLanguages, but we need to catch
          // to prevent unhandled promise rejection
          console.debug("Language fetch error (already handled):", error);
        });
      }, 100);
      // Prefilling sets input.value directly, which doesn't fire an "input" event,
      // so the duplicate check needs an explicit call here too.
      updateDuplicateWarning();
    }

    // Add checkbox for creating new file
    const createNewFileContainer = contentEl.createDiv({
      attr: { style: "margin-bottom: 1em;" },
    });
    const createNewFileCheckbox = createNewFileContainer.createEl("input", {
      type: "checkbox",
      attr: {
        id: "create-new-file-checkbox",
      },
    });
    // Set default value from settings
    if (this.settings.createNewFile) {
      createNewFileCheckbox.checked = true;
    }
    createNewFileCheckboxEl = createNewFileCheckbox;
    createNewFileContainer.createEl("label", {
      text: "Create new file (based on video title)",
      attr: {
        for: "create-new-file-checkbox",
        style: "margin-left: 0.5em; cursor: pointer;",
      },
    });

    // Add directory selector dropdown (only show when creating new file)
    const directoryContainer = contentEl.createDiv({
      attr: {
        style:
          "margin-bottom: 1em; margin-left: 1.5em; display: flex; align-items: center; gap: 0.5em;",
      },
    });
    directoryContainer.createEl("label", {
      text: "Directory:",
      attr: {
        style: "white-space: nowrap;",
      },
    });
    const directoryDropdown = directoryContainer.createEl("select", {
      attr: {
        id: "directory-dropdown",
        style: "flex: 1; min-width: 200px;",
      },
    });

    // Add "Current directory" option only if a file is open
    const hasActiveFile = !!this.app.workspace.getActiveFile();
    if (hasActiveFile) {
      directoryDropdown.add(new Option("Current directory", ""));
    }

    // Add "Default directory" option if configured
    const defaultDir = this.settings.defaultDirectory;
    if (defaultDir && defaultDir.trim() !== "") {
      directoryDropdown.add(new Option(`Default directory (${defaultDir})`, "__default__"));
    }

    // Add saved directories
    const savedDirs = this.settings.savedDirectories || [];
    savedDirs.forEach((dir) => {
      if (dir && dir.trim() !== "") {
        directoryDropdown.add(new Option(dir, dir));
      }
    });

    // Set default directory if configured, otherwise use first available option
    if (defaultDir && defaultDir.trim() !== "") {
      directoryDropdown.value = "__default__";
    } else if (!hasActiveFile && directoryDropdown.options.length > 0) {
      // No active file and no default - select first available option
      directoryDropdown.value = directoryDropdown.options[0].value;
    }

    // Add file format selector (only show when creating new file)
    const fileFormatContainer = contentEl.createDiv({
      attr: {
        style: "margin-bottom: 1em; margin-left: 1.5em;",
      },
    });
    fileFormatContainer.createEl("label", {
      text: "File formats (select one or more):",
      attr: {
        style: "display: block; margin-bottom: 0.5em;",
      },
    });

    // Only add formats that are enabled in settings
    const enabledFormats = this.settings.fileFormats || ["markdown"];
    const formatOptions: Record<string, string> = {
      markdown: "Markdown (.md)",
      pdf: "PDF",
      srt: "SRT Subtitles (.srt)",
    };

    const formatCheckboxes: Record<string, HTMLInputElement> = {};
    enabledFormats.forEach((format) => {
      const checkboxContainer = fileFormatContainer.createDiv({
        attr: { style: "display: flex; align-items: center; margin-bottom: 0.4em;" },
      });

      const checkbox = checkboxContainer.createEl("input", {
        type: "checkbox",
        attr: { id: `format-${format}` },
      });

      // Pre-check all formats the user has enabled in settings
      checkbox.checked = true;
      formatCheckboxes[format] = checkbox;

      void checkboxContainer.createEl("label", {
        text: formatOptions[format],
        attr: {
          for: `format-${format}`,
          style: "margin-left: 0.5em; cursor: pointer; flex: 1;",
        },
      });

      // Auto-check createNewFile if PDF or SRT is selected
      checkbox.addEventListener("change", () => {
        if ((format === "pdf" || format === "srt") && checkbox.checked) {
          if (!createNewFileCheckbox.checked) {
            createNewFileCheckbox.checked = true;
            updateCreateNewFileVisibility();
            updateDuplicateWarning();
          }
        }
      });
    });

    // Show/hide directory and file format container based on createNewFile checkbox
    const updateCreateNewFileVisibility = () => {
      const show = createNewFileCheckbox.checked;
      directoryContainer.style.display = show ? "flex" : "none";
      fileFormatContainer.style.display = show ? "block" : "none";
    };
    createNewFileCheckbox.addEventListener("change", updateCreateNewFileVisibility);
    createNewFileCheckbox.addEventListener("change", updateDuplicateWarning);
    updateCreateNewFileVisibility();
    updateDuplicateWarning();

    // Add checkbox for including video URL
    const includeUrlContainer = contentEl.createDiv({
      attr: { style: "margin-bottom: 1em;" },
    });
    const includeUrlCheckbox = includeUrlContainer.createEl("input", {
      type: "checkbox",
      attr: {
        id: "include-video-url-checkbox",
      },
    });
    if (this.settings.includeVideoUrl) {
      includeUrlCheckbox.checked = true;
    }
    includeUrlContainer.createEl("label", {
      text: "Include video URL",
      attr: {
        for: "include-video-url-checkbox",
        style: "margin-left: 0.5em; cursor: pointer;",
      },
    });

    // Add checkbox for tagging with channel name
    const tagChannelContainer = contentEl.createDiv({
      attr: { style: "margin-bottom: 1em;" },
    });
    const tagChannelCheckbox = tagChannelContainer.createEl("input", {
      type: "checkbox",
      attr: {
        id: "tag-channel-checkbox",
      },
    });
    if (this.settings.tagWithChannelName) {
      tagChannelCheckbox.checked = true;
    }
    tagChannelContainer.createEl("label", {
      text: "Tag with channel name",
      attr: {
        for: "tag-channel-checkbox",
        style: "margin-left: 0.5em; cursor: pointer;",
      },
    });

    // Check if any LLM provider is configured
    const hasAnyProviderKey =
      this.callbacks.hasProviderKey("openai") ||
      this.callbacks.hasProviderKey("gemini") ||
      this.callbacks.hasProviderKey("claude") ||
      (this.settings.customProviders ?? []).some((p) =>
        this.callbacks.hasProviderKey(p.id)
      );

    // Only show LLM-related options if at least one provider is configured
    let useLLMCheckbox: HTMLInputElement | null = null;
    let providerDropdown: HTMLSelectElement | null = null;
    let generateSummaryCheckbox: HTMLInputElement | null = null;
    let promptDropdown: HTMLSelectElement | null = null;
    let promptTextarea: HTMLTextAreaElement | null = null;
    let savePromptButton: HTMLButtonElement | null = null;
    const promptOptions = getPromptOptions(this.settings);
    let currentPromptOption = resolvePromptOption(this.settings, this.settings.lastSelectedPromptId);

    if (hasAnyProviderKey) {
      // Add checkbox for enabling LLM processing (placed before provider dropdown)
      const useLLMContainer = contentEl.createDiv({
        attr: { style: "margin-bottom: 1em;" },
      });
      useLLMCheckbox = useLLMContainer.createEl("input", {
        type: "checkbox",
        attr: {
          id: "use-llm-checkbox",
        },
      });
      useLLMContainer.createEl("label", {
        text: "Use LLM processing",
        attr: {
          for: "use-llm-checkbox",
          style: "margin-left: 0.5em; cursor: pointer;",
        },
      });

      // Add provider selection dropdown
      const providerContainer = contentEl.createDiv({
        attr: {
          style:
            "margin-bottom: 1em; display: flex; align-items: center; gap: 0.5em;",
        },
      });
      providerContainer.createEl("label", {
        text: "LLM provider:",
        attr: {
          style: "white-space: nowrap;",
        },
      });
      providerDropdown = providerContainer.createEl("select", {
        attr: {
          id: "llm-provider-dropdown",
          style: "flex: 1;",
        },
      });

      // Only add providers that have configured API keys
      if (this.callbacks.hasProviderKey("openai")) {
        providerDropdown.add(new Option("OpenAI", "openai"));
      }
      if (this.callbacks.hasProviderKey("gemini")) {
        providerDropdown.add(new Option("Google Gemini", "gemini"));
      }
      if (this.callbacks.hasProviderKey("claude")) {
        providerDropdown.add(new Option("Anthropic Claude", "claude"));
      }
      for (const customProvider of this.settings.customProviders ?? []) {
        if (this.callbacks.hasProviderKey(customProvider.id)) {
          providerDropdown.add(new Option(customProvider.name, customProvider.id));
        }
      }

      // Set default value to the current provider if it has a key, otherwise first available
      const currentProvider = this.settings.llmProvider || "openai";
      const hasCurrentProviderKey = this.callbacks.hasProviderKey(currentProvider);
      if (hasCurrentProviderKey) {
        providerDropdown.value = currentProvider;
      }

      // Default LLM checkbox to checked based on useLLMProcessing setting
      if (this.settings.useLLMProcessing && hasAnyProviderKey) {
        useLLMCheckbox.checked = true;
      }

      // Prompt selection dropdown — only shown once more than Default exists
      const promptSelectContainer = contentEl.createDiv({
        attr: {
          style:
            "margin-bottom: 0.5em; display: flex; align-items: center; gap: 0.5em;",
        },
      });
      promptSelectContainer.style.display = promptOptions.length > 1 ? "flex" : "none";
      promptSelectContainer.createEl("label", {
        text: "System prompt:",
        attr: { style: "white-space: nowrap;" },
      });
      promptDropdown = promptSelectContainer.createEl("select", {
        attr: { id: "prompt-dropdown", style: "flex: 1;" },
      });
      for (const option of promptOptions) {
        promptDropdown.add(new Option(option.name, option.id));
      }
      promptDropdown.value = currentPromptOption.id;

      // Collapsed by default — the prompt textarea takes up a lot of vertical
      // space and most fetches just use the selected prompt as-is.
      const editPromptContainer = contentEl.createDiv({
        attr: { style: "margin-bottom: 0.5em;" },
      });
      const editPromptCheckbox = editPromptContainer.createEl("input", {
        type: "checkbox",
        attr: { id: "edit-prompt-checkbox" },
      });
      editPromptContainer.createEl("label", {
        text: "Edit prompt for this fetch",
        attr: {
          for: "edit-prompt-checkbox",
          style: "margin-left: 0.5em; cursor: pointer;",
        },
      });

      // One-off prompt text, editable for this fetch only
      const promptTextareaContainer = contentEl.createDiv({
        attr: { style: "margin-bottom: 1em;" },
      });
      promptTextareaContainer.hide();
      editPromptCheckbox.addEventListener("change", () => {
        if (editPromptCheckbox.checked) {
          promptTextareaContainer.show();
        } else {
          promptTextareaContainer.hide();
        }
      });

      promptTextarea = promptTextareaContainer.createEl("textarea", {
        attr: {
          id: "prompt-textarea",
          rows: "6",
          style: "width: 100%; resize: vertical;",
        },
      });
      promptTextarea.value = currentPromptOption.body;

      const savePromptRow = promptTextareaContainer.createDiv({
        attr: {
          style:
            "display: none; margin-top: 0.5em; gap: 0.5em; align-items: center;",
        },
      });
      const savePromptNameInput = savePromptRow.createEl("input", {
        type: "text",
        placeholder: "Name for this prompt",
        attr: { style: "flex: 1;" },
      });
      savePromptButton = savePromptRow.createEl("button", {
        text: "Save as new prompt",
      });

      const updateSavePromptVisibility = () => {
        const dirty = isPromptDirty(promptTextarea!.value, currentPromptOption);
        savePromptRow.style.display = dirty ? "flex" : "none";
      };
      promptTextarea.addEventListener("input", updateSavePromptVisibility);

      promptDropdown.addEventListener("change", () => {
        currentPromptOption =
          promptOptions.find((o) => o.id === promptDropdown!.value) ??
          currentPromptOption;
        promptTextarea!.value = currentPromptOption.body;
        updateSavePromptVisibility();
      });

      savePromptButton.addEventListener("click", () => {
        void (async () => {
          const name = savePromptNameInput.value.trim();
          const body = promptTextarea!.value;
          if (!name) {
            new Notice("Please enter a name for this prompt", 5000);
            return;
          }
          if (!body.trim()) {
            new Notice("Prompt text cannot be empty", 5000);
            return;
          }
          savePromptButton!.disabled = true;
          try {
            const newPrompt = await this.callbacks.saveNewPrompt(name, body);
            promptOptions.push(newPrompt);
            promptDropdown!.add(new Option(newPrompt.name, newPrompt.id));
            promptDropdown!.value = newPrompt.id;
            currentPromptOption = newPrompt;
            promptSelectContainer.style.display = promptOptions.length > 1 ? "flex" : "none";
            savePromptNameInput.value = "";
            updateSavePromptVisibility();
          } finally {
            savePromptButton!.disabled = false;
          }
        })();
      });

      // Add checkbox for generating summary (must be defined before updateLLMDependentControls)
      const generateSummaryContainer = contentEl.createDiv({
        attr: { style: "margin-bottom: 1em;" },
      });
      generateSummaryCheckbox = generateSummaryContainer.createEl("input", {
        type: "checkbox",
        attr: {
          id: "generate-summary-checkbox",
        },
      });
      if (this.settings.generateSummary) {
        generateSummaryCheckbox.checked = true;
      }

      const generateSummaryLabel = generateSummaryContainer.createEl("label", {
        text: `Generate summary`,
        attr: {
          for: "generate-summary-checkbox",
          style: "margin-left: 0.5em; cursor: pointer;",
        },
      });

      // Disable provider dropdown and summary checkbox when LLM processing is unchecked
      const updateLLMDependentControls = () => {
        const llmEnabled = useLLMCheckbox!.checked;
        providerDropdown!.disabled = !llmEnabled;
        generateSummaryCheckbox!.disabled = !llmEnabled;
        promptDropdown!.disabled = !llmEnabled;
        promptTextarea!.disabled = !llmEnabled;
        editPromptCheckbox.disabled = !llmEnabled;
        // Uncheck summary if LLM is disabled
        if (!llmEnabled) {
          generateSummaryCheckbox!.checked = false;
        }
      };
      useLLMCheckbox.addEventListener("change", updateLLMDependentControls);
      updateLLMDependentControls();

      // Update summary label based on selected provider
      const updateSummaryLabel = () => {
        generateSummaryLabel.textContent = `Generate summary`;
      };

      providerDropdown.addEventListener("change", updateSummaryLabel);
    }

    const buttonContainer = contentEl.createDiv({
      attr: { style: "text-align: right;" },
    });

    const cancelButton = buttonContainer.createEl("button", { text: "Cancel" });
    cancelButton.addEventListener("click", () => {
      if (!isSubmitting) {
        this.close();
        return;
      }
      // Fetch/LLM work is already running: there's no in-flight request to
      // abort, so flag it and let the next checkpoint (between chunks, between
      // file formats, before file creation) stop it. The modal closes itself
      // once that work unwinds and onSubmit's promise resolves.
      cancellationToken.cancelled = true;
      cancelButton.disabled = true;
      cancelButton.setText("Cancelling…");
    });

    const submitButton = buttonContainer.createEl("button", {
      text: "Fetch transcript",
    });
    submitButton.addClass("youtube-transcript-button-secondary");
    submitButtonEl = submitButton;
    submitButton.disabled = hasDuplicate;

    // isSubmitting also guards against double-submission (e.g. clicking Fetch or
    // pressing Enter again) while a fetch is already in progress and the modal is
    // still open.
    const handleSubmit = () => {
      if (isSubmitting || hasDuplicate) return;
      try {
        const url = input.value.trim();
        if (!url) {
          return;
        }
        // Get selected file formats
        const selectedFormats = Object.entries(formatCheckboxes)
          .filter(([_, checkbox]) => checkbox.checked)
          .map(([format]) => format as "markdown" | "pdf" | "srt");

        if (selectedFormats.length === 0) {
          new Notice("Please select at least one file format", 5000);
          return;
        }

        // PDF and SRT formats always require creating a new file
        const hasPdfOrSrt = selectedFormats.includes("pdf") || selectedFormats.includes("srt");
        const createNewFile = hasPdfOrSrt ? true : createNewFileCheckbox.checked;
        const includeVideoUrl = includeUrlCheckbox.checked;
        const generateSummary = hasAnyProviderKey && generateSummaryCheckbox
          ? generateSummaryCheckbox.checked
          : false;
        const useLLM = hasAnyProviderKey && useLLMCheckbox
          ? useLLMCheckbox.checked
          : false;
        // Get selected provider (default to settings if not available)
        const llmProvider = providerDropdown
          ? (providerDropdown.value)
          : this.settings.llmProvider;
        const tagWithChannelName = tagChannelCheckbox.checked;
        // Get selected directory from dropdown
        // Empty string = current directory, __default__ = default directory, other = specific directory
        let selectedDirectory: string | null = null;
        if (createNewFile) {
          const dirValue = directoryDropdown.value;
          if (dirValue === "") {
            selectedDirectory = null;
          } else if (dirValue === "__default__") {
            selectedDirectory = this.settings.defaultDirectory || null;
          } else {
            selectedDirectory = dirValue;
          }
        }
        // Get selected language (empty string = auto-select)
        const languageCode = languageDropdown.value === "" ? null : languageDropdown.value;
        // Resolved prompt text/id for this fetch (irrelevant when LLM is off)
        const promptText = useLLM && promptTextarea ? promptTextarea.value : "";
        const selectedPromptId = promptDropdown
          ? promptDropdown.value
          : this.settings.lastSelectedPromptId;

        isSubmitting = true;
        submitButton.disabled = true;
        submitButton.setText("Fetching…");
        if (savePromptButton) savePromptButton.disabled = true;

        const result = this.onSubmit({
          url,
          createNewFile,
          includeVideoUrl,
          generateSummary,
          useLLM,
          llmProvider,
          selectedDirectory,
          tagWithChannelName,
          fileFormats: selectedFormats,
          languageCode,
          promptText,
          selectedPromptId,
          cancellationToken,
        });
        if (result instanceof Promise) {
          result.then(() => {
            this.close();
          }).catch((error: unknown) => {
            console.error("Error in onSubmit callback:", error);
            // Don't close modal on error so user can retry
            isSubmitting = false;
            submitButton.disabled = hasDuplicate;
            submitButton.setText("Fetch transcript");
            if (savePromptButton) savePromptButton.disabled = false;
            // Reset Cancel in case it was clicked but the job failed for an
            // unrelated reason first; otherwise a retry would reuse this same
            // token and abort instantly as already-cancelled.
            cancellationToken.cancelled = false;
            cancelButton.disabled = false;
            cancelButton.setText("Cancel");
          });
        } else {
          this.close();
        }
      } catch (error) {
        console.error("Error in submit button handler:", error);
        isSubmitting = false;
        submitButton.disabled = hasDuplicate;
        submitButton.setText("Fetch transcript");
        if (savePromptButton) savePromptButton.disabled = false;
      }
    };

    submitButton.addEventListener("click", handleSubmit);

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        handleSubmit();
      }
    });

    input.focus();
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

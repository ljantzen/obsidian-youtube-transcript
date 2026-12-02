# AI Agent Guidelines for obsidian-ytt

This document provides context and guidelines for AI coding assistants working on the obsidian-ytt (YouTube Transcript) Obsidian plugin.

## Project Overview

**What this plugin does:**
- Fetches YouTube video transcripts and embeds them in Obsidian notes
- Supports optional LLM processing (OpenAI, Gemini, Claude) for transcript cleanup and summarization
- Offers both Markdown and PDF output formats
- Provides flexible directory organization with cover notes for PDFs

**Technology stack:**
- TypeScript
- Obsidian Plugin API
- Vitest for testing
- ESBuild for bundling
- ESLint for linting

## Architecture

### Core Components

```
src/
├── main.ts                # Plugin entry point, orchestrates everything
├── youtube.ts             # YouTube API interaction, transcript fetching, LLM routing (processWithLLM)
├── llm/                   # LLM provider integrations
│   ├── openai.ts
│   ├── gemini.ts
│   ├── claude.ts
│   ├── custom.ts          # OpenAI-compatible custom providers
│   ├── chunking.ts        # Splits long transcripts into parts, joins results, handles truncation
│   ├── requestTimeout.ts  # Timeout that pauses while Obsidian is backgrounded
│   ├── resumeOnVisible.ts # Retries a call dropped by backgrounding once the app is visible again
│   ├── modelFetcher.ts    # Fetches available models from APIs
│   └── parser.ts          # Builds the single-request prompt, parses LLM responses
├── modals/                # User-facing dialogs (URL modal, retry, error modals)
├── settings.ts            # Default settings and constants
├── settingsTab.ts         # Settings UI (declarative getSettingDefinitions API)
├── settingsTabHelpers.ts  # Model dropdown and refresh button helpers
├── providerUtils.ts       # hasProviderKey(), getProviderName()
├── fileFormatHandlers.ts  # Per-format (markdown/pdf/srt) handlers
├── srtFormatter.ts        # SRT generation
├── pdfGenerator.ts        # PDF generation from transcripts
├── types.ts               # TypeScript interfaces
├── utils/                 # frontmatter, path and template variable helpers
└── utils.ts               # Shared utilities
```

### Key Data Flow

1. **User triggers command** → `main.ts:fetchTranscript()`
2. **URL modal opens** → `modals/youtubeUrlModal.ts:YouTubeUrlModal`
3. **Video ID extracted** → `utils.ts:extractVideoId()`
4. **Transcript fetched** → `youtube.ts:getYouTubeTranscript()`
5. **Optional LLM processing** → `youtube.ts:processWithLLM()` → `llm/{provider}.ts:processWith{Provider}()` → `llm/chunking.ts:processTranscriptInChunks()`
6. **File created** → `main.ts:createTranscriptFile()`
   - PDF: `pdfGenerator.ts:generatePdfFromMarkdown()`
   - Markdown: Direct file creation

## Development Workflows

### Making Changes

1. **Always run tests after changes:**
   ```bash
   npm test
   ```

2. **Run linter to catch issues:**
   ```bash
   npm run lint          # Check
   npm run lint:fix      # Auto-fix
   ```

3. **Build to verify TypeScript:**
   ```bash
   npm run build
   ```

4. **For active development:**
   ```bash
   npm run dev  # Watch mode with auto-rebuild
   ```

### Testing Philosophy

- **Comprehensive coverage:** Over 650 tests covering most functionality
- **Test files mirror source structure:** `test/featureName.test.ts`
- **Uses Vitest with happy-dom** for DOM APIs
- **Obsidian APIs are mocked** where needed. The `obsidian` package only ships type declarations, so `vitest.config.ts` aliases it to `test/__mocks__/obsidian.ts` (a minimal `Notice` and `requestUrl`). This lets tests import `src/` modules that import `obsidian`; use `vi.mock("obsidian", ...)` in a test when you need specific behavior
- **Pure functions are tested thoroughly** (e.g., `utils.ts`)

### Common Test Patterns

```typescript
// Basic function test
it('should sanitize filename correctly', () => {
  expect(sanitizeFilename('Video: Title!')).toBe('Video Title');
});

// Testing with settings
it('should respect setting', () => {
  const settings = { ...DEFAULT_SETTINGS, someSetting: true };
  // Test logic
});

// Async operations
it('should fetch transcript', async () => {
  const result = await getYouTubeTranscript('videoId');
  expect(result).toBeDefined();
});
```

## Key Conventions

### LLM Provider Structure

Every provider follows the same shape, so long transcripts are never truncated:

- A `requestCompletion(prompt)` closure sends **one** request and returns `LLMCompletion` = `{ text, truncated }`. `truncated` must be true when the provider stopped at its output limit (OpenAI/custom: `finish_reason === "length"`, Gemini: `finishReason === "MAX_TOKENS"`, Claude: `stop_reason === "max_tokens"`).
- `requestCompletion` races its request against `raceWithTimeout()` from `llm/requestTimeout.ts`, not a raw `setTimeout`: the countdown pauses while Obsidian is backgrounded (`document.hidden`) and resumes the remaining budget when it's visible again, so returning from a backgrounded app doesn't trigger an instant, spurious timeout.
- `makeRequest()` passes that closure to `processTranscriptInChunks()` together with a `ChunkedProcessingState` created once per call, then runs `parseLLMResponse()` on the result.
- Retry handling (timeout, rate limit) wraps `makeRequest()`. Because the state lives outside it, a retry resumes after the last finished part.
- Every `processWith{Provider}()` takes an optional `cancellationToken?: CancellationToken` (`types.ts`) and passes it straight through to `processTranscriptInChunks()`. It isn't checked inside `requestCompletion` itself — Obsidian's `requestUrl()` has no `AbortSignal`, so an in-flight request can't be cancelled — only between chunks and before the summary request, via `throwIfCancelled()` from `llm/cancellation.ts`.

`processTranscriptInChunks()` sends short transcripts (≤ `DEFAULT_CHUNK_SIZE`, 12,000 chars) as one request built by `buildPrompt()`. Longer transcripts, or a single request that came back truncated, are split into parts. Each part gets a prompt from `buildChunkPrompt()` with the headings so far and the end of the previous output (`buildPartContext()`). A truncated part is split in two and retried, the summary is requested separately, and parts are joined with `joinProcessedParts()`, which repairs repeated titles and re-opened sections.

Independently of that splitting, `processTranscriptInChunks()` also wraps the provider's `complete` once with `withResumeRetry()` from `llm/resumeOnVisible.ts`, used for the single-request path, every chunk, and the summary request alike. If a call fails after the document was hidden at any point during it, the wrapper waits for `visibilitychange` back to visible and retries automatically (reporting via `statusCallback`) instead of propagating the error — a failure that happened entirely in the foreground is rethrown immediately, unaffected. This is what makes backgrounding-dropped connections recover on their own instead of forcing the user through `RetryModal`.

Don't send the whole transcript in a single request from a provider, and don't hard-code a low output token limit: that is what caused truncated transcripts before.

### Settings Management

- **All settings defined in:** `types.ts:YouTubeTranscriptPluginSettings`
- **Defaults in:** `settings.ts:DEFAULT_SETTINGS`
- **Changing the default prompt:** Add the previous `DEFAULT_PROMPT` to `LEGACY_DEFAULT_PROMPTS` in `settings.ts`, so users who never customized it get the new default on load (`normalizeSavedPrompt()`)
- **Backward compatibility pattern:**
  ```typescript
  // In main.ts onload()
  if (this.settings.newSetting === undefined) {
    this.settings.newSetting = DEFAULT_SETTINGS.newSetting;
    await this.saveSettings();
  }
  ```

### Error Handling

- **User-facing errors:** Use `Notice` class
  ```typescript
  new Notice('Error message shown to user');
  ```
- **LLM operations:** Use `RetryConfirmationModal` for failures
- **Validation errors:** Throw with descriptive messages

### File Organization

- **Keep functions focused:** Single responsibility
- **Extract utilities:** Pure functions go in `utils.ts`
- **Provider pattern:** Each LLM provider exports `processWith{Provider}()` (see [LLM Provider Structure](#llm-provider-structure))
- **No circular dependencies:** Main imports from modules, not vice versa

## Common Tasks

### Adding a New LLM Provider

1. Create `src/llm/newprovider.ts` with a `processWith{Provider}()` function following the structure in [LLM Provider Structure](#llm-provider-structure): a `requestCompletion()` that returns `{ text, truncated }`, routed through `processTranscriptInChunks()`
2. Add provider to `types.ts:LLMProvider` union type and route it in `youtube.ts:processWithLLM()`
3. Update `providerUtils.ts:hasProviderKey()` for API key validation
4. Add model fetcher to `llm/modelFetcher.ts`
5. Update `settingsTab.ts` with settings UI
6. Add tests in `test/llmProviderIntegration.test.ts`; chunking behavior is covered provider-independently in `test/chunkedLLMProcessing.test.ts`

### Adding a New Setting

1. Add to `types.ts:YouTubeTranscriptPluginSettings`
2. Add default to `settings.ts:DEFAULT_SETTINGS`
3. Add backward compatibility check in `main.ts:onload()`
4. Add UI in `settingsTab.ts`
5. Update affected logic
6. Add tests

### Modifying Directory Selection

**Critical file:** `src/main.ts:createTranscriptFile()`

Current logic (simplified):
```typescript
if (selectedDirectory !== null) {
  directory = selectedDirectory;
} else if (activeFile) {
  directory = activeFile.path.substring(0, activeFile.path.lastIndexOf("/"));
} else {
  throw new Error("Cannot determine directory...");
}
```

**Important:** PDF nesting happens AFTER basic directory selection, further down in the same function.

### Working with PDFs

- **Generation:** `pdfGenerator.ts:generatePdfFromMarkdown()`
- **Cover notes:** Created when `createPdfCoverNote = true`
- **Nesting logic:** In `main.ts:createTranscriptFile()`, after basic directory selection
- **Documentation:** See `PDF-HANDLING.md` for complete specification

## Codebase Navigation Tips

### Finding Functionality

| Task | File | Function/Area |
|------|------|---------------|
| Transcript fetching | `youtube.ts` | `getYouTubeTranscript()` |
| LLM routing | `youtube.ts` | `processWithLLM()` |
| LLM requests | `llm/{provider}.ts` | `processWith{Provider}()` |
| Long transcript chunking | `llm/chunking.ts` | `processTranscriptInChunks()` |
| Directory selection | `main.ts` | `createTranscriptFile()` |
| PDF generation | `pdfGenerator.ts` | `generatePdfFromMarkdown()` |
| URL parsing | `utils.ts` | `extractVideoId()` |
| Filename sanitization | `utils.ts` | `sanitizeFilename()` |
| Settings UI | `settingsTab.ts` | `getSettingDefinitions()` |
| Modal dialogs | `modals/` | One file per modal |

### Understanding Settings

```typescript
// Core settings
fileFormats: ("markdown" | "pdf" | "srt")[] // Available output formats
createNewFile: boolean               // New file vs insert into current
defaultDirectory: string | null      // Default location for files

// PDF-specific settings
createPdfCoverNote: boolean          // Create MD note alongside PDF
pdfCoverNoteLocation: string         // Where to put cover notes

// LLM settings
useLLMProcessing: boolean            // Enable LLM cleanup
llmProvider: "openai" | "gemini" | "claude"
generateSummary: boolean             // Create summary section
```

### Important Quirks

1. **Template variables** are replaced in multiple places:
   - File names: `defaultNoteName`, `defaultCoverNoteName`
   - Paths: `pdfCoverNoteLocation`
   - Variables: `{VideoName}`, `{ChannelName}`, `{PdfDirectory}`

2. **Directory creation timing:**
   - Must happen AFTER all path calculations
   - Including PDF nesting logic
   - See the directory creation step near the end of `main.ts:createTranscriptFile()`

3. **Sanitization is critical:**
   - All filenames go through `sanitizeFilename()`
   - Removes/replaces invalid filesystem characters
   - Tested extensively in `test/sanitizeFilename.test.ts`

4. **Language selection:**
   - `preferredLanguage` can be comma-separated (e.g., "no,en,de")
   - Falls back through list until match found
   - Empty string = auto-select

## Testing Best Practices

### When Adding Features

1. **Write tests alongside code** - not after
2. **Test edge cases:**
   - Empty strings
   - Missing/null values
   - No active file
   - Invalid input
3. **Test settings interactions:**
   - Multiple settings enabled
   - Conflicting settings
   - Missing required settings

### Test Organization

```typescript
describe('Feature Name', () => {
  describe('sub-feature or edge case', () => {
    it('should handle specific scenario', () => {
      // Test
    });
  });
});
```

### Running Specific Tests

```bash
npx vitest run extractVideoId     # Run single test file
npm run test:watch                # Watch mode
npm run test:coverage             # Generate coverage report
```

## Common Pitfalls to Avoid

1. **Don't break backward compatibility** without migration code
2. **Don't forget to update tests** when changing behavior
3. **Don't modify `utils.ts` without updating tests** - utilities are heavily tested
4. **Don't create directories too early** - wait until final path is determined
5. **Don't assume active file exists** - always check for null
6. **Don't hard-code paths** - use path manipulation functions
7. **Don't ignore linter warnings** - they often catch real issues

## Documentation

### When to Update Docs

- **README.md:** User-facing features, installation, basic usage
- **PDF-HANDLING.md:** PDF-related behavior, settings, examples
- **TESTING.md:** Testing infrastructure, commands, coverage
- **AGENTS.md:** (this file) - Agent-specific guidance
- **GEMINI.md:** Gemini-specific context and conventions

### Documentation Style

- Be concise but complete
- Use code examples where helpful
- Include settings JSON examples
- Explain "why" not just "what"
- Update examples when behavior changes

## Debugging Tips

### Common Issues

**"Cannot determine directory" error:**
- Check if `selectedDirectory` is passed correctly
- Verify `activeFile` exists when expected
- Look at directory selection logic in `main.ts`

**PDF not created:**
- Check `pdfGenerator.ts` for errors
- Verify markdown input is valid
- Check directory exists and is writable

**LLM processing fails:**
- Verify API key is set and valid
- Check timeout settings (`openaiTimeout`, applied to each request, including each part of a long transcript)
- Look at provider-specific error handling
- On mobile, a failure right after switching back to Obsidian is expected to self-heal: `llm/requestTimeout.ts` pauses the timeout while backgrounded, and `llm/resumeOnVisible.ts` retries a dropped call once visible again. If it's still failing, the problem isn't backgrounding

**LLM output is incomplete:**
- Check the provider's `truncated` detection (see [LLM Provider Structure](#llm-provider-structure))
- Look for "response was truncated" warnings in the console
- For output that is shortened without being truncated, lower `DEFAULT_CHUNK_SIZE` in `llm/chunking.ts`

**Tests failing after changes:**
- Run `npm test` to see specific failures
- Check if you updated default settings
- Verify backward compatibility isn't broken

## Working with This Codebase

### Before Making Changes

1. Read relevant test files to understand expected behavior
2. Check `PDF-HANDLING.md` if touching PDF logic
3. Look at existing similar features for patterns
4. Understand the full data flow (see Architecture section)

### After Making Changes

1. Run full test suite: `npm test`
2. Run linter: `npm run lint`
3. Build: `npm run build`
4. Update documentation if user-facing behavior changed
5. Consider adding tests for new edge cases

### Code Review Checklist

- [ ] Tests added/updated
- [ ] Linter passes
- [ ] Build succeeds
- [ ] Backward compatibility maintained
- [ ] Documentation updated if needed
- [ ] No hard-coded values
- [ ] Error handling in place
- [ ] Settings validated

## File Size Reference

- **main.ts:** ~1200 lines - plugin core logic
- **youtube.ts:** ~900 lines - transcript fetching and LLM routing
- **settingsTab.ts:** ~950 lines - settings UI
- **llm/chunking.ts:** ~400 lines - long transcript processing
- **pdfGenerator.ts:** ~350 lines - PDF generation
- **utils.ts:** ~250 lines - shared utilities

Large files are well-organized with clear function boundaries. Don't hesitate to extract logic into new files if it improves clarity.

## Getting Help

- **Tests are documentation:** Look at test files to understand expected behavior
- **Custom instructions:** See custom_instruction sections (project overview, conventions)
- **Obsidian API:** https://docs.obsidian.md/Plugins/Getting+started/Build+a+plugin
- **TypeScript:** Strict mode enabled, pay attention to type errors

## Version Information

This document is for agents working with the obsidian-ytt plugin codebase. Last updated during the "Chunked LLM processing for long transcripts" change (September 2026).

**Current test count:** 691 tests across 37 test files  
**Build system:** ESBuild with TypeScript  
**Node version:** Compatible with Obsidian's bundled version

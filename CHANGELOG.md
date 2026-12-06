# Changelog

All notable changes to ChatForge are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.21.1] - 2026-12-06

### Added
- Added resizable conversation history sidebar with a remembered width.
- Added opt-in agent-wire streaming with live response text.

### Changed
- Sidebar edges now resize panels without accidentally collapsing them.
- Moved chat completions to the agent-core harness and improved release pipeline performance.

---

## [0.21.0] - 2026-11-18

### Added
- Added a compact, searchable system prompt picker with a Done button and an Esc shortcut for leaving the editor.
- Added click-to-toggle edges on the history and chat details sidebars, plus a corner hit area for the details toggle.

### Changed
- Softened resting borders on text fields while keeping focus rings and contrast requirements intact.
- Smaller `xs` button size for compact side-panel actions.

### Fixed
- Fixed the `Ctrl+Shift+\` shortcut never toggling the chat details panel.

---

## [0.20.0] - 2026-11-17

### Added
- Added model information and journal management API endpoints.
- Added message cost and cache token tracking with model pricing.
- Added a chat details panel for conversation settings and system prompts.

### Changed
- Refreshed the chat interface, composer, model selector, and settings with a consistent design system.

### Fixed
- Improved new chat onboarding, streaming recovery, and settings behavior.
- Fixed streamed cost display and improved source titles and lists.

## [0.19.0] - 2026-11-14

### Changed
- Moved server-side tool orchestration to the agent-core harness.
- Updated the Electron runtime to Node 24.

### Fixed
- Improved Anthropic request compatibility for Claude 5.5 and reasoning controls across providers.
- Fixed OpenRouter continuations and Gemini reasoning request handling.
- Improved conversation title generation, upstream streaming errors, and API key redaction.

## [0.18.8] - 2026-06-28

### Added
- Show raw text toggle in assistant message toolbar
- Firecrawl API now supports usage without an API key


## [0.18.7] - 2026-06-11

### Fixed
- Fixed thinking blocks not being returned when using the Anthropic provider


## [0.18.6] - 2026-06-11

### Changed
- Updated Node.js base image to 24.16.0 in Docker setups
- Pinned Playwright to version 1.60.0
- Updated GitHub Actions workflows to latest versions


## [0.18.5] - 2026-06-11

### Added
- Adaptive reasoning controls and enhanced thinking support for Anthropic

### Fixed
- Release script now uses dev.sh for consistent command execution


## [0.18.4] - 2026-05-16

### Added
- Keyboard shortcuts for New Chat and Model Selector
- Unseen finish notification
- Cache read and creation token usage tracking

### Changed
- Enhanced prompt caching to include first system message and last user message
- Improved cache usage formatting and added tool usage extraction
- Grouped reasoning and tool segments into expandable blocks
- Updated web_search_exa tool to align with official Exa API guide

### Fixed
- JudgeModal layout adjustments
- Judge model compatibility by removing unsupported temperature parameter


## [0.18.3] - 2026-04-29

### Added
- llama.cpp provider support
- Reasoning control support for DeepSeek API
- Ability to select reasoning effort for judge model

### Fixed
- System prompt clearing now takes effect in conversations that previously had a system prompt set
- Providers without API keys (e.g., local llama.cpp servers) now display correctly


## [0.18.2] - 2026-04-27

### Added
- Enhanced token refresh mechanism to include rotated refresh token

### Fixed
- Primary column header now displays the provided model name instead of "Primary"
- Token speed not displaying during streaming
- Branch not found error after network error
- Regenerating middle message not creating new branch


## [0.18.1] - 2026-04-24

### Added
- Ability to modify reasoning effort, tools, and other settings when regenerating messages from error state
- Error retry handling in chat composer
- User-friendly error messages when provider connections fail

### Changed
- Conversation branch switching on the UI is now read-only; branches are marked as active only when performing write operations
- Enhanced error handling throughout chat components

### Fixed
- Branch creation no longer occurs when message generation fails
- Flickering provider and model labels during streaming
- Improved tool metadata validation in web search tools and error handling in provider routes


## [0.18.0] - 2026-04-18

### Added
- `disableTextInput` prop to MessageInput component to lock input while showing generate button
- Model tracking and display support across backend persistence and frontend message UI
- Response facade pattern for standardized response handling with native Response brand check preservation
- NODE_ENV production override for Next.js builds in entrypoint script
- Enhanced error handling in persistence and streaming processes

### Changed
- Scroll event handling optimized for improved performance during resizing
- Mouse hover tracking implemented for scroll controls visibility
- Next.js upgraded to 16.2.4 with ESLint configuration migrated to flat config
- Node.js version requirement upgraded to v24
- Tailwind configuration migrated to ESM format

### Fixed
- Scroll behavior when transitioning from thinking to final answer
- Token speed counting freeze occurring after first tool call
- Model response being stopped early due to incorrect idle timeout check logic


## [0.17.2] - 2026-04-15

### Added
- `noRevisionBranch` option to message send pipeline for streamlined message updates
- Compare mode for message editing and deletion, enabling in-place updates without creating revision branches
- Precise token generation duration tracking with tool-call aware clock pausing

### Breaking Changes
- Removed automatic database retention cleanup logic and associated configuration


## [0.17.1] - 2026-04-13

### Added
- Branch deletion functionality for conversation branching operations
- Retry status handling across providers with improved error management and user feedback
- Structured message_events support for consistent non-streaming data processing
- extractAssistantCopyText utility to filter reasoning blocks from assistant messages during copy operations

### Changed
- Enhanced ReasoningBlock and Markdown components with improved state management for streaming behavior
- Improved sync metadata handling for conversation branching operations
- Buffered streaming text handling in message delivery pipeline
- Normalized streaming responses into structured message_events format for consistency

### Fixed
- Incorrect LaTeX escaping of currency units following forward slashes in Markdown
- Upstream error handling and provider compatibility
- Persistence branch management during streaming operations
- Streaming disconnection reliability issues
- Reasoning content and tool call persistence in non-streaming mode
- Development-only streaming updates causing skipped tokens (React flushSync)
- Currency detection logic preventing incorrect math block escaping
- Escaping of LaTeX math expressions containing operators


## [0.17.0] - 2026-04-09

### Added
- Conversation branching system with active branch management and navigation
- User message editing with revision tracking and regeneration support
- Message revision viewing to see and restore previous message versions
- Message revision snapshot creation and pruning logic
- Right sidebar state management with localStorage persistence
- Version display in UI
- Two new reasoning effort levels: "none" and "xhigh"

### Changed
- Enhanced type definitions and error handling in chat hooks
- Improved selectConversation type to include branchId support
- Chat persistence now pinned to request branches
- Prevented branch switches during active streaming to maintain consistency
- Bound revision snapshots to single turns for better management

### Fixed
- 11 bugs in conversation branches system
- SQLite integer coercion when finding messages by client ID UUID
- Duplicate in-flight request IDs now properly rejected
- Message edits now preserved on branch switch failures
- Upstream error content now displays correctly
- Enforced user-only message edits


## [0.16.3] - 2026-04-06

### Added
- Reasoning effort support and thought processing for Gemini 3 and 2.5 models


## [0.16.2] - 2026-04-03

### Added
- Conversation search functionality

### Fixed
- Fixed inability to regenerate when user message contains attachments
- Fixed attachment send parity for file/audio uploads with Enter key behavior
- Fixed parallel tool calls not working with Gemini provider
- Fixed custom parameter handling in retry requests

### Changed
- Improved error recovery for reasoning models that fail to produce tool calls or final messages

## [0.16.1] - 2026-01-30

### Added
- User context to draft management for improved conversation handling

### Changed
- Extracted web-fetch to standalone package for reusability

### Fixed
- Deduplicate outputs by tool_call_id or name to prevent double rendering during streaming
- Tool output requiring double-click to expand now expands on single click


## [0.16.0] - 2026-01-29

### Added
- Explicit OpenAI provider types: `openai-responses` for the official OpenAI Responses API and `openai-completions` for OpenAI-compatible providers like OpenRouter or local LLMs
- Periodic log cleanup for upstream logs in non-test environments

### Changed
- Replaced URL-based provider heuristic with specific provider type configuration

### Fixed
- Error message no longer persists when changing conversations
- Error message clears without requiring user interaction

### Removed
- Unused `quality_level` parameter
- Unused dependencies and exports


## [0.15.3] - 2026-01-29

### Added
- Reddit content fetching via JSON API for improved reliability

### Fixed
- Draft content now persists when switching conversations or starting a new chat
- Stale cache and data leakage issues that occurred when switching users


## [0.15.2] - 2026-01-29

### Fixed
- Fixed tool call ID collision between users in multi-user environments
- Fixed issue where different users could not reuse the same provider name or ID
- Fixed Gemini provider not fetching model list in background
- Fixed hung providers blocking background refresh or batch model list calls
- Fixed code blocks inside thinking blocks causing premature closure of thinking block
- Fixed session index drift with new migration consistency test

### Changed
- Cleaned up config.provider design for improved maintainability


## [0.15.1] - 2026-01-27

### Added
- Customizable storage keys for favorites and recent models in ModelSelector and JudgeModal
- Bias-mitigation masking mechanism for the model evaluation (judgment) feature

### Changed
- Refactored comparison feature into ModelSelector using contextual actions per row for improved UX
- Decoupled judge model selection from the primary chat model with persistence support
- Judge model selection now orders selected model to the top for easy recognition

### Fixed
- Title generation request being called many times in comparison mode
- Cannot change provider in judge model selector
- Cannot use Gemini provider models as judge
- Type errors
- API integration for better maintainability


## [0.15.0] - 2026-01-26

### Added
- N-way judge evaluation for comparing responses from multiple models with configurable judge models
- Real-time conversation title updates for new and existing conversations

### Changed
- Improved backend test coverage with additional test cases
- Improved frontend test coverage with additional test cases
- Enhanced useChat hook for better maintainability and reliability
- Refactored MessageList.tsx component for improved code quality
- Optimized mobile UI header row layout
- Judge evaluation now uses actual model names instead of generic 'primary' label
- Removed category parameters from SearXNG search tool for better search result quality

### Fixed
- Type errors in codebase
- Ensured messageId is correctly assigned in useChat hook for non-primary conversation cases
- ChatHeader dropdown styling for consistent behavior across breakpoints
- Reduced test output noise with `--silent` flag


## [0.14.1] - 2026-01-24

### Changed
- Improved visual presentation of judge response display
- Updated delete icon to use consistent Trash component across UI


## [0.14.0] - 2026-01-24

### Added
- **Judge/Evaluation System** - Compare model responses with automated judge model evaluation, scoring, and reasoning
- **Custom Request Parameters** - User-defined request parameters with multi-select support for advanced API configuration
- **Usage Tracking with Timing Metrics** - Comprehensive performance insights including prompt tokens, cached tokens, and timing data
- **Judge Response Management** - Delete judge responses from evaluation comparisons

### Changed
- **Message ID Protocol** - Unified to use UUIDs consistently for assistant responses across frontend and backend
- **OpenAI API Compatibility** - Updated response_format parameter handling (moved to text.format for compatibility)
- **Judge Response Format** - Enhanced judge evaluation response structure for better display and usability

### Fixed
- **Custom Parameters UI** - Improved width consistency in custom request parameter popup items
- **Message ID Handling** - Resolved issue where frontend mixed sequential (integer-based) and UUID formats in judge requests


## [0.13.2] - 2026-01-23

### Added
- Clear button for custom parameters and tools to quickly reset configurations
- Copy button for custom parameters settings to duplicate existing configurations
- Auto-generated IDs for custom parameter settings for better tracking and management


## [0.13.1] - 2026-01-22

### Added
- Show content of custom parameters on hover for better visibility

### Changed
- Improved tooltip visual styling

### Fixed
- Tooltips no longer remain visible after clicking buttons that open popups
- Corrected prompt_tokens calculation in timings to properly account for cached tokens


## [0.13.0] - 2026-01-22

### Added
- Custom server parameters support for advanced configuration
- Usage tracking with timing metrics for improved performance insights
- Multiple selection support for Custom Request Params
- Additional metadata in conversation creation responses

### Changed
- Improved Custom Request Params setting design
- Enhanced usage extraction and timing normalization for better performance metrics
- Reduced toolbar clutter by hiding message toolbars until hover
- Consolidated search functionality into Tools selector (wrench icon), removing dedicated web search button

### Fixed
- Premature ending of thinking blocks containing code blocks
- Loading animation persisting when errors occur
- Incorrect monospace font styling in thinking blocks


## [0.12.4] - 2026-01-21

### Fixed
- Inline code blocks now correctly display in monospaced font (CSS variable scoping issue resolved)
- Browsers no longer attempt to autofill API key fields in settings
- Firecrawl tool is now properly disabled when no API key is configured


## [0.12.3] - 2026-01-19

### Added
- Firecrawl search tool integration
- Changelog extraction and automatic inclusion in GitHub release body

### Changed
- Refactored settings modal for improved organization

### Fixed
- Model list not updating after changing provider configuration
- Last items in model selector not fully visible


## [0.12.2] - 2026-01-09

### Fixed
- **Dark mode readability** - Improved text contrast in dark mode for better legibility
- **Code block display** - Fixed code block headers that were covering message content
- **Documentation** - Corrected image link in README

### Changed
- **Updated guides** - Added setup instructions for Electron desktop app and Playwright browser automation

---

## [0.12.1] - 2026-01-08

### Fixed
- **Dark mode** - Improved text color contrast in dark mode
- **Token counter** - Fixed token streaming speed measurement

---

## [0.12.0] - 2026-01-07

### Added
- **Voice input** - Record and send voice messages directly in the chat
- **Audio for Gemini** - Gemini model now supports audio input and generation
- **Image generation with Gemini** - Generate images using Gemini's image generation capability
- **Persistent sidebar state** - Your sidebar preferences now save when you reload

### Fixed
- **Audio player sizing** - Fixed layout issues when audio players appear in messages

---

## [0.11.0] - 2025-12-20

### Added
- **Image generation in chats** - Generate images directly within your conversations without interruption
- **Better file display** - Improved readability of uploaded documents and text files

### Fixed
- **Image generation feedback** - Visual indicator now shows when images are being generated
- **Error handling** - Error messages now clear properly when you continue chatting
- **Login stability** - Fixed occasional authentication issues during token refresh

---

## [0.10.6] - 2025-12-10

### Fixed
- **Message history** - Draft messages no longer accidentally appear in conversation history

---

## [0.10.5] - 2025-12-08

### Added
- **Linked conversations** - Conversations can now reference and include messages from other conversations
- **Faster model switching** - Models now load faster with background caching and batch fetching

---

## [0.10.4] - 2025-12-05

### Added
- **Better token tracking** - Token usage now shows direction (input vs output) for clarity

### Changed
- **Cleaner metadata** - Consolidated token and model info into a single display

---

## [0.10.3] - 2025-12-01

### Added
- **Fork conversations** - Fork button restored to user messages for exploring alternative paths

### Changed
- **Improved token display** - Better visualization of token usage

---

## [0.10.2] and earlier

For detailed information on changes in earlier versions, please refer to the [git commit history](https://github.com/qduc/chat/commits/main).

---

## Version Comparison

Want to see exactly what changed between versions?

- [v0.12.2 vs v0.12.1](https://github.com/qduc/chat/compare/v0.12.1...v0.12.2)
- [v0.12.1 vs v0.12.0](https://github.com/qduc/chat/compare/v0.12.0...v0.12.1)
- [v0.12.0 vs v0.11.0](https://github.com/qduc/chat/compare/v0.11.0...v0.12.0)
- [All changes since v0.12.2](https://github.com/qduc/chat/compare/v0.12.2...HEAD)

---

**Tip:** Check the [README](./README.md) for setup instructions and feature documentation.

'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { ArrowUp, ArrowDown, Bot } from 'lucide-react';
import { Button, IconButton } from './ui/Button';
import { cn } from '../lib/cn';
import { useChat } from '../hooks/useChat';
import { useConversationUrlSync } from '../hooks/useConversationUrlSync';
import { useResizableRightSidebar } from '../hooks/useResizableRightSidebar';
import { useScrollControls } from '../hooks/useScrollControls';
import { ChatSidebar } from './ChatSidebar';
import { ChatHeader } from './ChatHeader';
import { MessageList } from './MessageList';
import { MessageInput, type MessageInputRef } from './MessageInput';
import { RightSidebar } from './RightSidebar';
import { PanelEdge } from './ui/PanelEdge';
import { sidebarShortcut, useModKey } from '../lib/shortcuts';
import SettingsModal from './SettingsModal';
import { AuthModal, AuthMode } from './auth/AuthModal';
import type { ChatMessage, MessageContent } from '../lib';
import { conversations as conversationsApi } from '../lib/api';
import { buildChatInfo } from '../lib/chatInfo';

export function buildBaseMessagesAfterLocalEdit({
  currentMessages,
  reloadedMessages,
  messageId,
  updatedContent,
  compareMode,
}: {
  currentMessages: ChatMessage[];
  reloadedMessages?: ChatMessage[] | null;
  messageId: string;
  updatedContent: MessageContent;
  compareMode: boolean;
}): ChatMessage[] {
  const currentIndex = currentMessages.findIndex((message) => message.id === messageId);
  const fallbackMessages =
    currentIndex >= 0
      ? [
          ...currentMessages.slice(0, currentIndex),
          {
            ...currentMessages[currentIndex],
            content: updatedContent,
            comparisonResults: undefined,
          },
        ]
      : currentMessages;

  const sourceMessages = reloadedMessages ?? fallbackMessages;

  if (!compareMode) {
    return sourceMessages;
  }

  const reloadedIndex = sourceMessages.findIndex((message) => message.id === messageId);
  if (reloadedIndex === -1) {
    return fallbackMessages;
  }

  return sourceMessages.slice(0, reloadedIndex + 1).map((message, index) => {
    if (index === reloadedIndex) {
      return {
        ...message,
        content: updatedContent,
        comparisonResults: undefined,
      };
    }

    return message.comparisonResults ? { ...message, comparisonResults: undefined } : message;
  });
}

export function isComposerBlockedByAssistantError(messages: ChatMessage[]): boolean {
  const latestMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  return latestMessage?.role === 'assistant' && latestMessage.status === 'error';
}

export function ChatV2() {
  const chat = useChat();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [isModelSelectorOpen, setIsModelSelectorOpen] = useState(false);

  const urlSync = useConversationUrlSync({
    conversationId: chat.conversationId,
    selectConversation: chat.selectConversation,
    newChat: chat.newChat,
    refreshConversations: chat.refreshConversations,
  });

  const rightSidebar = useResizableRightSidebar({
    collapsed: chat.rightSidebarCollapsed,
  });
  const leftSidebar = useResizableRightSidebar({
    collapsed: chat.sidebarCollapsed,
    side: 'left',
  });

  const {
    messageListRef,
    scrollButtons,
    showScrollButtons,
    setScrollButtons,
    scrollToBottom,
    scrollToTop,
  } = useScrollControls();

  // Track whether the pointer is currently within the scroll-controls area so
  // we can keep the buttons visible while the user is hovering over them.
  const [isHoveringScrollControls, setIsHoveringScrollControls] = useState(false);
  const scrollControlsRef = useRef<HTMLDivElement | null>(null);
  const hideTimeoutRef = useRef<number | null>(null);
  const lastPosRef = useRef({ x: 0, y: 0 });

  // Use pointerenter/pointerleave on the container to avoid a global mousemove
  // handler. On leave we start a short timeout and then verify the cursor
  // position with elementFromPoint before hiding (handles race conditions).
  useEffect(() => {
    const el = scrollControlsRef.current;
    if (!el || typeof window === 'undefined') return;

    const onEnter = () => {
      if (hideTimeoutRef.current) {
        window.clearTimeout(hideTimeoutRef.current);
        hideTimeoutRef.current = null;
      }
      setIsHoveringScrollControls(true);
    };

    const onLeave = (ev: PointerEvent) => {
      lastPosRef.current = { x: ev.clientX, y: ev.clientY };
      hideTimeoutRef.current = window.setTimeout(() => {
        const p = lastPosRef.current;
        const hit = document.elementFromPoint(p.x, p.y) as Element | null;
        if (!hit || !el.contains(hit)) {
          setIsHoveringScrollControls(false);
        } else {
          setIsHoveringScrollControls(true);
        }
        hideTimeoutRef.current = null;
      }, 200);
    };

    const onMove = (ev: PointerEvent) => {
      lastPosRef.current = { x: ev.clientX, y: ev.clientY };
    };

    el.addEventListener('pointerenter', onEnter);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('pointermove', onMove);

    return () => {
      el.removeEventListener('pointerenter', onEnter);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('pointermove', onMove);
      if (hideTimeoutRef.current) {
        window.clearTimeout(hideTimeoutRef.current);
        hideTimeoutRef.current = null;
      }
    };
  }, []);

  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchKey = searchParams?.toString();
  const messageInputRef = useRef<MessageInputRef>(null);
  const messageInputContainerRef = useRef<HTMLDivElement>(null);
  const [messageInputHeight, setMessageInputHeight] = useState(0);
  const [isMobile, setIsMobile] = useState(false);
  const modKey = useModKey();
  const hasCheckedMobileRef = useRef(false);

  const modelAvailability = useMemo(() => {
    if (chat.isLoadingModels || chat.modelOptions.length === 0) {
      return { locked: false, missing: [] as string[] };
    }

    const optionValues = new Set(chat.modelOptions.map((option) => option.value));
    const resolveModel = (modelId: string) => {
      if (!modelId) return null;
      if (optionValues.has(modelId)) return modelId;

      if (!modelId.includes('::')) {
        const providerId = chat.modelToProvider[modelId] || '';
        if (providerId) {
          const qualified = `${providerId}::${modelId}`;
          if (optionValues.has(qualified)) return qualified;
        }

        const suffixMatch = chat.modelOptions.find((option) =>
          option.value.endsWith(`::${modelId}`)
        );
        if (suffixMatch) return suffixMatch.value;
      }

      return null;
    };

    const candidates = [chat.model, ...chat.compareModels].filter(Boolean);
    const missing: string[] = [];
    const seen = new Set<string>();

    for (const modelId of candidates) {
      if (seen.has(modelId)) continue;
      seen.add(modelId);
      if (!resolveModel(modelId)) {
        missing.push(modelId);
      }
    }

    const hasConversation = chat.messages.length > 0 || !!chat.conversationId;
    const hasComparison = chat.compareModels.length > 0;
    return {
      locked: hasConversation && hasComparison && missing.length > 0,
      missing,
    };
  }, [
    chat.isLoadingModels,
    chat.modelOptions,
    chat.modelToProvider,
    chat.model,
    chat.compareModels,
    chat.messages.length,
    chat.conversationId,
  ]);

  const unavailableModelLabels = useMemo(
    () =>
      modelAvailability.missing.map((modelId) =>
        modelId.includes('::') ? modelId.split('::')[1] : modelId
      ),
    [modelAvailability.missing]
  );
  const modelLockReason = modelAvailability.locked
    ? `Unavailable model${unavailableModelLabels.length === 1 ? '' : 's'}: ${unavailableModelLabels.join(
        ', '
      )}. Refresh models to resume.`
    : undefined;
  const modelSelectionLocked =
    modelAvailability.locked || (chat.messages.length > 0 && chat.compareModels.length > 0);
  const modelSelectionLockReason = modelAvailability.locked
    ? modelLockReason
    : 'Primary model is locked for comparison chats after the first message. Start a new chat to change.';
  const needsProviderSetup = !chat.isLoadingModels && chat.modelOptions.length === 0;
  const needsModelSelection = !chat.isLoadingModels && !needsProviderSetup && !chat.model;
  const canSend =
    !modelAvailability.locked &&
    !needsProviderSetup &&
    !needsModelSelection &&
    !chat.isLoadingModels;
  const composerBlockedByError = isComposerBlockedByAssistantError(chat.messages);
  const composerDisabled = !canSend;
  const composerDisabledReason = modelLockReason;
  const composerTextInputDisabled = composerBlockedByError;

  const { sidebarCollapsed, rightSidebarCollapsed, toggleSidebar, toggleRightSidebar } = chat;

  // Detect mobile screen size and auto-collapse sidebars on mount
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (hasCheckedMobileRef.current) return;

    const mobile = window.innerWidth < 768; // md breakpoint
    setIsMobile(mobile);

    // Auto-collapse both sidebars on initial mount if mobile
    if (mobile) {
      if (!sidebarCollapsed) {
        toggleSidebar();
      }
      if (!rightSidebarCollapsed) {
        toggleRightSidebar();
      }
    }

    hasCheckedMobileRef.current = true;
  }, [sidebarCollapsed, rightSidebarCollapsed, toggleSidebar, toggleRightSidebar]);

  // Track window resize for responsive behavior
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobile(mobile);
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Simple event handlers
  const handleCopy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {}
  }, []);

  const handleShowLogin = useCallback(() => {
    setAuthMode('login');
    setShowAuthModal(true);
  }, []);

  const handleShowRegister = useCallback(() => {
    setAuthMode('register');
    setShowAuthModal(true);
  }, []);

  // On phones the history drawer covers the chat, so close it once a choice is made.
  const closeMobileDrawer = useCallback(() => {
    if (isMobile && !chat.sidebarCollapsed) chat.toggleSidebar();
  }, [isMobile, chat]);

  const handleSelectConversation = useCallback(
    async (id: string) => {
      closeMobileDrawer();
      urlSync.markLoadingConversation();
      await chat.selectConversation(id);
    },
    [chat, urlSync, closeMobileDrawer]
  );

  const handleNewChat = useCallback(() => {
    closeMobileDrawer();
    chat.newChat();
    // Focus the message input after a short delay to ensure the component is ready
    setTimeout(() => {
      messageInputRef.current?.focus();
    }, 0);
  }, [chat, closeMobileDrawer]);

  const handleFocusMessageInput = useCallback(() => {
    messageInputRef.current?.focus();
  }, []);

  // Keyboard shortcut for toggling sidebar (Ctrl/Cmd + \)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // e.code, not e.key: with Shift held, the key reports '|' on most layouts.
      const isBackslash = e.code === 'Backslash' || e.key === '\\';
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && isBackslash) {
        e.preventDefault();
        chat.toggleSidebar();
        return;
      }
      // Keyboard shortcut for toggling right sidebar (Ctrl/Cmd + Shift + \)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (isBackslash || e.key === '|')) {
        e.preventDefault();
        chat.toggleRightSidebar();
        return;
      }
      // Keyboard shortcut for new conversation (Ctrl/Cmd + Shift + O)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'o') {
        e.preventDefault();
        handleNewChat();
        return;
      }
      // Keyboard shortcut for opening model selector (Ctrl + M)
      if (e.ctrlKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (!modelSelectionLocked) {
          setIsModelSelectorOpen(true);
        }
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRetryMessage = useCallback(
    async (messageId: string, timelineMessages?: typeof chat.messages) => {
      if (!canSend) return;
      if (chat.status === 'streaming') return;
      const sourceMessages = timelineMessages ?? chat.messages;
      if (sourceMessages.length === 0) return;

      // Find the message index
      const idx = sourceMessages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      const message = sourceMessages[idx];
      if (message.role !== 'assistant') return;

      // Keep only messages up to (but not including) the message being retried
      const base = sourceMessages.slice(0, idx);
      chat.regenerate(base);
    },
    [canSend, chat]
  );

  const handleRetryComparisonModel = useCallback(
    async (messageId: string, modelId: string) => {
      if (!canSend) return;
      if (chat.status === 'streaming') return;
      await chat.retryComparisonModel(messageId, modelId);
    },
    [canSend, chat]
  );

  const handleApplyLocalEdit = useCallback(
    async (messageId: string, updatedContent: MessageContent) => {
      if (!canSend) return;
      if (chat.status === 'streaming') {
        await chat.stopStreaming();
      }

      const idx = chat.messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      if (chat.conversationId) {
        try {
          await conversationsApi.editMessage(
            chat.conversationId,
            messageId,
            updatedContent,
            chat.compareMode,
            chat.viewedBranchId
          );
        } catch {
          return;
        }
      }

      const selection = chat.conversationId
        ? await chat.selectConversation(chat.conversationId)
        : null;
      const baseMessages = buildBaseMessagesAfterLocalEdit({
        currentMessages: chat.messages,
        reloadedMessages: selection?.messages,
        messageId,
        updatedContent,
        compareMode: chat.compareMode,
      });
      if (!selection) {
        chat.setMessages(baseMessages);
      }
      chat.cancelEdit();

      if (baseMessages.length && baseMessages[baseMessages.length - 1].role === 'user') {
        chat.regenerate(baseMessages);
      }
    },
    [canSend, chat]
  );

  const handleSwitchBranch = useCallback(
    async (branchId: string) => {
      if (!chat.conversationId || !branchId || branchId === chat.viewedBranchId) return;
      if (chat.pending.streaming || chat.status === 'streaming') return;
      if (
        chat.editingMessageId &&
        typeof window !== 'undefined' &&
        !window.confirm('Discard your unsaved edit and switch branches?')
      ) {
        return;
      }
      await chat.switchBranch(branchId);
      if (chat.editingMessageId) {
        chat.cancelEdit();
      }
    },
    [chat]
  );

  const handleFork = useCallback(
    (messageId: string, modelId: string, timelineMessages?: typeof chat.messages) => {
      const sourceMessages = timelineMessages ?? chat.messages;
      const idx = sourceMessages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      const forkModelId = modelId === 'primary' ? chat.model : modelId;
      const newMessages = sourceMessages.slice(0, idx + 1).map((message) => {
        if (message.role !== 'assistant') {
          return message.comparisonResults ? { ...message, comparisonResults: undefined } : message;
        }

        if (modelId !== 'primary') {
          const comparison = message.comparisonResults?.[modelId];
          if (comparison) {
            return {
              ...message,
              content: comparison.content ?? '',
              tool_calls: comparison.tool_calls,
              tool_outputs: comparison.tool_outputs,
              message_events: comparison.message_events,
              usage: comparison.usage,
              comparisonResults: undefined,
            };
          }
        }

        return message.comparisonResults ? { ...message, comparisonResults: undefined } : message;
      });

      // Capture current settings to preserve them
      const currentModel = forkModelId || chat.model;
      const currentProviderId = chat.providerId;
      const currentUseTools = chat.useTools;
      const currentEnabledTools = chat.enabledTools;
      const currentShouldStream = chat.shouldStream;
      const currentReasoningEffort = chat.reasoningEffort;
      const currentSystemPrompt = chat.systemPrompt;
      const currentActiveSystemPromptId = chat.activeSystemPromptId;

      chat.newChat();
      chat.setCompareModels([]);
      chat.setMessages(newMessages);

      // Restore settings
      if (currentModel) chat.setModel(currentModel);
      if (currentModel?.includes('::')) {
        chat.setProviderId(currentModel.split('::')[0]);
      } else if (currentProviderId) {
        chat.setProviderId(currentProviderId);
      }
      chat.setUseTools(currentUseTools);
      chat.setEnabledTools(currentEnabledTools);
      chat.setShouldStream(currentShouldStream);
      chat.setReasoningEffort(currentReasoningEffort);
      chat.setActiveSystemPromptId(currentActiveSystemPromptId);
      if (currentSystemPrompt !== null) {
        chat.setInlineSystemPromptOverride(currentSystemPrompt);
      }
    },
    [chat]
  );

  const handleGenerate = useCallback(() => {
    if (!canSend) return;
    if (chat.messages.length > 0) {
      chat.regenerate(chat.messages);
    }
  }, [canSend, chat]);

  const showGenerateButton =
    chat.messages.length > 0 &&
    chat.messages[chat.messages.length - 1].role === 'user' &&
    chat.status !== 'streaming' &&
    !chat.pending.streaming &&
    canSend;

  // Scroll to bottom when a conversation is loaded (not when first created)
  useEffect(() => {
    if (chat.conversationId && urlSync.isLoadingConversation) {
      // Use a timeout to allow the message list to render before scrolling
      setTimeout(() => {
        scrollToBottom('auto');
        // Reset the ref after scrolling
        urlSync.clearLoadingConversation();
      }, 0);
    }
    // We only want to run this when the conversation ID changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.conversationId]);

  const [hasUnseenFinish, setHasUnseenFinish] = useState(false);
  const prevIsBusyRef = useRef(false);

  useEffect(() => {
    const isBusy = chat.status === 'streaming' || chat.pending.streaming;
    const wasBusy = prevIsBusyRef.current;
    prevIsBusyRef.current = isBusy;

    if (wasBusy && !isBusy && typeof document !== 'undefined' && document.hidden) {
      setHasUnseenFinish(true);
    }
  }, [chat.status, chat.pending.streaming]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (!document.hidden) setHasUnseenFinish(false);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const sidebarTitle = chat.conversations
      .find((convo) => convo.id === chat.conversationId)
      ?.title?.trim();
    const activeTitle = (chat.currentConversationTitle ?? sidebarTitle)?.trim();
    const baseTitle = activeTitle ? `${activeTitle} - ChatForge` : 'ChatForge';
    const nextTitle = hasUnseenFinish ? `(*) ${baseTitle}` : baseTitle;

    const applyTitle = () => {
      document.title = nextTitle;
    };

    applyTitle();

    if (typeof window === 'undefined') return;

    const frameId = window.requestAnimationFrame(applyTitle);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [
    pathname,
    searchKey,
    chat.conversationId,
    chat.conversations,
    chat.currentConversationTitle,
    hasUnseenFinish,
  ]);

  // Clear the input immediately when the user presses send, then invoke sendMessage
  const handleSend = useCallback(() => {
    if (composerDisabled) return;
    const messageToSend = chat.input;
    // clear input right away so the UI feels responsive
    chat.setInput('');
    // call sendMessage with the captured content so it doesn't rely on chat.input after clearing
    void chat.sendMessage(messageToSend);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerDisabled, chat.input, chat.setInput, chat.sendMessage]);

  const handleSuggestionClick = useCallback(
    (text: string) => {
      chat.setInput(chat.input ? `${chat.input}\n\n${text}` : text);
      messageInputRef.current?.focus();
    },
    [chat]
  );

  const startedAt = chat.conversationId
    ? (chat.conversations.find((convo) => convo.id === chat.conversationId)?.created_at ?? null)
    : null;
  const chatInfo = useMemo(
    () =>
      buildChatInfo({
        model: chat.model,
        providerId: chat.providerId,
        modelGroups: chat.modelGroups,
        reasoningEffort: chat.reasoningEffort,
        useTools: chat.useTools,
        enabledTools: chat.enabledTools,
        customRequestParams: chat.customRequestParams,
        customRequestParamsId: chat.customRequestParamsId,
        shouldStream: chat.shouldStream,
        startedAt,
      }),
    [
      chat.model,
      chat.providerId,
      chat.modelGroups,
      chat.reasoningEffort,
      chat.useTools,
      chat.enabledTools,
      chat.customRequestParams,
      chat.customRequestParamsId,
      chat.shouldStream,
      startedAt,
    ]
  );

  // Observe MessageInput container height changes
  useEffect(() => {
    const container = messageInputContainerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setMessageInputHeight(entry.contentRect.height);
      }
    });

    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, []);

  return (
    <div className="relative flex h-dvh max-h-dvh overflow-x-hidden bg-canvas">
      {/* Mobile Sidebar Overlay */}
      {isMobile && (!chat.sidebarCollapsed || !chat.rightSidebarCollapsed) && (
        <div
          className="fixed inset-0 z-40 bg-overlay transition-opacity md:hidden"
          onClick={() => {
            if (!chat.sidebarCollapsed) chat.toggleSidebar();
            if (!chat.rightSidebarCollapsed) chat.toggleRightSidebar();
          }}
          aria-hidden="true"
        />
      )}

      {/* Left Sidebar - Overlay on mobile, static on desktop */}
      {chat.historyEnabled && (
        <div
          className={`
            ${chat.sidebarCollapsed ? '-translate-x-full md:translate-x-0' : 'translate-x-0'}
            fixed md:relative inset-y-0 left-0 z-50 md:z-auto
            transition-transform duration-200
          `}
        >
          {!chat.sidebarCollapsed && (
            <PanelEdge
              side="right"
              direction="left"
              hint="Drag to resize"
              onDragStart={leftSidebar.handleResizeStart}
              active={leftSidebar.isResizing}
              className="z-50"
            />
          )}
          <ChatSidebar
            conversations={chat.conversations}
            nextCursor={chat.nextCursor}
            loadingConversations={chat.loadingConversations}
            conversationId={chat.conversationId}
            collapsed={chat.sidebarCollapsed}
            width={isMobile ? undefined : leftSidebar.width}
            isResizing={leftSidebar.isResizing}
            onSelectConversation={handleSelectConversation}
            onDeleteConversation={chat.deleteConversation}
            onLoadMore={chat.loadMoreConversations}
            onRefresh={chat.refreshConversations}
            onNewChat={handleNewChat}
            onToggleCollapse={chat.toggleSidebar}
            searchQuery={chat.searchQuery}
            onSearch={chat.searchConversations}
            unsavedPlaceholder={!chat.conversationId && chat.messages.length > 0}
          />
        </div>
      )}

      <div className="flex flex-col flex-1 min-w-0">
        <ChatHeader
          isStreaming={chat.status === 'streaming'}
          onNewChat={handleNewChat}
          model={chat.model}
          onModelChange={chat.setModel}
          onProviderChange={chat.setProviderId}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onShowLogin={handleShowLogin}
          onShowRegister={handleShowRegister}
          onRefreshModels={chat.forceRefreshModels}
          isLoadingModels={chat.isLoadingModels}
          groups={chat.modelGroups}
          fallbackOptions={chat.modelOptions}
          modelToProvider={chat.modelToProvider}
          modelSelectorOpen={isModelSelectorOpen}
          onModelSelectorOpenChange={setIsModelSelectorOpen}
          onFocusMessageInput={handleFocusMessageInput}
          onToggleLeftSidebar={chat.toggleSidebar}
          onToggleRightSidebar={chat.toggleRightSidebar}
          rightSidebarOpen={!chat.rightSidebarCollapsed}
          showLeftSidebarButton={chat.historyEnabled}
          showRightSidebarButton={true}
          selectedComparisonModels={chat.compareModels}
          onComparisonModelsChange={chat.setCompareModels}
          comparisonLocked={chat.messages.length > 0}
          comparisonLockReason="Model comparison is locked after the first message. Start a new chat to change."
          modelSelectionLocked={modelSelectionLocked}
          modelSelectionLockReason={modelSelectionLockReason}
        />
        <div className="flex flex-1 min-h-0 min-w-0">
          <div className="flex flex-col flex-1 relative min-w-0">
            <MessageList
              messages={chat.messages}
              pending={chat.pending}
              error={chat.error}
              conversationId={chat.conversationId}
              compareModels={chat.compareModels}
              primaryModelLabel={chat.model}
              modelGroups={chat.modelGroups}
              modelOptions={chat.modelOptions}
              linkedConversations={chat.linkedConversations}
              evaluations={chat.evaluations}
              evaluationDrafts={chat.evaluationDrafts}
              canSend={canSend}
              editingMessageId={chat.editingMessageId}
              editingContent={chat.editingContent}
              onCopy={handleCopy}
              onEditMessage={chat.startEdit}
              onCancelEdit={chat.cancelEdit}
              onSaveEdit={chat.saveEdit}
              onApplyLocalEdit={handleApplyLocalEdit}
              onEditingContentChange={chat.updateEditContent}
              onRetryMessage={handleRetryMessage}
              onRetryComparisonModel={handleRetryComparisonModel}
              onJudge={chat.judgeComparison}
              onDeleteJudgeResponse={chat.deleteJudgeResponse}
              onScrollStateChange={setScrollButtons}
              containerRef={messageListRef}
              onSuggestionClick={handleSuggestionClick}
              onFork={handleFork}
              activeBranchId={chat.viewedBranchId}
              branches={chat.branches}
              onSwitchBranch={handleSwitchBranch}
              branchModeEnabled={!!chat.conversationId}
            />

            {/* Scroll Buttons - centered but visually minimal */}
            <div
              ref={scrollControlsRef}
              className="pointer-events-auto absolute left-1/2 z-10 flex -translate-x-1/2 flex-col gap-2 transition-[bottom]"
              style={{
                bottom: `${messageInputHeight + 32}px`, // 32px gap above MessageInput
              }}
            >
              {scrollButtons.showTop && (
                <IconButton
                  label="Scroll to top"
                  title="Scroll to top"
                  variant="secondary"
                  size="sm"
                  onClick={scrollToTop}
                  className={cn(
                    'rounded-full bg-surface transition-opacity',
                    showScrollButtons || isHoveringScrollControls
                      ? 'opacity-100'
                      : 'pointer-events-none opacity-0'
                  )}
                >
                  <ArrowUp />
                </IconButton>
              )}
              {scrollButtons.showBottom && (
                <IconButton
                  label="Scroll to bottom"
                  title="Scroll to bottom"
                  variant="secondary"
                  size="sm"
                  onClick={() => scrollToBottom()}
                  className={cn(
                    'rounded-full bg-surface transition-opacity',
                    showScrollButtons || isHoveringScrollControls
                      ? 'opacity-100'
                      : 'pointer-events-none opacity-0'
                  )}
                >
                  <ArrowDown />
                </IconButton>
              )}
            </div>

            {/* Flat backdrop behind the composer so messages don't show through. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute right-0 bottom-0 left-0 z-20 bg-canvas"
              style={{ height: `${messageInputHeight + 16}px` }}
            />
            <div
              ref={messageInputContainerRef}
              className="absolute bottom-2 left-1/2 z-30 flex w-full max-w-3xl -translate-x-1/2 flex-col gap-2 px-2 sm:bottom-4 sm:px-4 md:px-6"
            >
              {needsProviderSetup && (
                <div className="flex items-center justify-center gap-2 text-sm text-fg-muted">
                  No models available.
                  <Button variant="secondary" onClick={() => setIsSettingsOpen(true)}>
                    Set up a provider
                  </Button>
                </div>
              )}
              {needsModelSelection && (
                <div className="flex items-center justify-center gap-2 text-sm text-fg-muted">
                  Select a model to send.
                  <Button variant="secondary" onClick={() => setIsModelSelectorOpen(true)}>
                    Select model
                  </Button>
                </div>
              )}
              {showGenerateButton && (
                <div className="flex justify-center">
                  <Button variant="primary" onClick={handleGenerate}>
                    <Bot />
                    Generate Response
                  </Button>
                </div>
              )}
              <MessageInput
                ref={messageInputRef}
                input={chat.input}
                pending={chat.pending}
                onInputChange={chat.setInput}
                onSend={handleSend}
                onStop={chat.stopStreaming}
                useTools={chat.useTools}
                shouldStream={chat.shouldStream}
                onUseToolsChange={chat.setUseTools}
                enabledTools={chat.enabledTools}
                onEnabledToolsChange={chat.setEnabledTools}
                customRequestParams={chat.customRequestParams}
                customRequestParamsId={chat.customRequestParamsId}
                onCustomRequestParamsIdChange={chat.setCustomRequestParamsId}
                onShouldStreamChange={chat.setShouldStream}
                model={chat.model}
                reasoningEffort={chat.reasoningEffort}
                onReasoningEffortChange={chat.setReasoningEffort}
                modelCapabilities={chat.modelCapabilities}
                images={chat.images}
                onImagesChange={chat.setImages}
                audios={chat.audios}
                onAudiosChange={chat.setAudios}
                files={chat.files}
                onFilesChange={chat.setFiles}
                disabled={modelAvailability.locked}
                submitDisabled={!canSend}
                disabledReason={composerDisabledReason}
                disableTextInput={composerTextInputDisabled}
              />
            </div>
            <SettingsModal
              open={isSettingsOpen}
              onClose={() => setIsSettingsOpen(false)}
              onProvidersChanged={chat.forceRefreshModels}
              onSettingsChanged={chat.refreshUserSettings}
              modelGroups={chat.modelGroups}
              modelOptions={chat.modelOptions}
            />
            <AuthModal
              open={showAuthModal}
              onClose={() => setShowAuthModal(false)}
              initialMode={authMode}
            />
          </div>
          {/* Chat details panel - overlay drawer on mobile, static on desktop, gone when closed.
              It stays mounted while closed because it reports the effective system prompt. */}
          <div
            className={cn(
              'fixed inset-y-0 right-0 z-50 transition-transform duration-200 md:relative md:z-auto',
              chat.rightSidebarCollapsed ? 'invisible translate-x-full md:hidden' : 'translate-x-0'
            )}
          >
            {/* Whole left border: drag to resize (desktop). */}
            {!chat.rightSidebarCollapsed && (
              <PanelEdge
                side="left"
                direction="right"
                hint="Drag to resize"
                onDragStart={rightSidebar.handleResizeStart}
                active={rightSidebar.isResizing}
              />
            )}
            <RightSidebar
              userId={chat.user?.id}
              conversationId={chat.conversationId || undefined}
              onToggleCollapse={chat.toggleRightSidebar}
              onEffectivePromptChange={chat.setInlineSystemPromptOverride}
              onActivePromptIdChange={chat.setActiveSystemPromptId}
              conversationActivePromptId={chat.activeSystemPromptId}
              conversationSystemPrompt={chat.systemPrompt}
              width={rightSidebar.width}
              chatInfo={chatInfo}
              messages={chat.messages}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

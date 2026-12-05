import { config } from '../env.js';
import { generateOpenAIToolSpecs, generateToolSpecs } from './tools.js';
import { handleTurnJsonHarness, handleTurnStreamingHarness, handleTurnWireHarness } from './harness/harnessTurn.ts';
import { createProvider } from './providers/index.js';
import { writeAndFlush } from './streamUtils.js';
import { getConversationMetadata } from './responseUtils.js';
import { SimplifiedPersistence } from './simplifiedPersistence.js';
import { logger } from '../logger.js';
import { registerStreamAbort, unregisterStreamAbort } from './streamAbortRegistry.js';
import { getUserSetting } from '../db/userSettings.js';
import { normalizeCustomRequestParamsIds } from './customRequestParams.js';
import { REASONING_EFFORTS, normalizeReasoningEffort } from './reasoningEffort.js';
import { getConversationBranch } from '../db/branches.js';
import { getConversationById } from '../db/conversations.js';
import { getLastMessage, getPreviousUserMessage } from '../db/messages.js';

// --- Helpers: sanitize, validate, selection, and error shaping ---

function sanitizeContent(content) {
  if (typeof content === 'string' || Array.isArray(content)) return content;
  if (content === null || content === undefined) return '';
  return String(content);
}

async function sanitizeIncomingBody(bodyIn, helpers = {}) {
  const body = { ...bodyIn };
  const providerStreamInput = typeof bodyIn.provider_stream === 'boolean'
    ? bodyIn.provider_stream
    : (typeof bodyIn.providerStream === 'boolean' ? bodyIn.providerStream : undefined);

  // Normalize incoming system prompt
  const rawSystemPrompt = typeof bodyIn.system_prompt === 'string'
    ? bodyIn.system_prompt.trim()
    : '';

  // Inject system prompt as leading system message
  try {
    if (rawSystemPrompt) {
      const systemMsg = { role: 'system', content: rawSystemPrompt };
      if (!Array.isArray(body.messages)) body.messages = [];
      if (body.messages.length > 0 && body.messages[0] && body.messages[0].role === 'system') {
        // Replace existing first system message to avoid duplicates
        body.messages[0] = systemMsg;
      } else {
        body.messages.unshift(systemMsg);
      }
    }
  } catch {
    // ignore mapping errors
  }
  // Strip non-upstream fields
  delete body.conversation_id;
  delete body.branch_id;
  delete body.provider_id; // frontend-selected provider (handled server-side only)
  delete body.provider; // internal provider selection field
  delete body.streamingEnabled;
  delete body.toolsEnabled;
  delete body.researchMode;
  delete body.system_prompt;
  delete body.providerStream;
  delete body.client_request_id;
  delete body.custom_request_params_id;
  delete body.custom_request_params;

  if (providerStreamInput !== undefined) {
    body.provider_stream = providerStreamInput;
  } else if (typeof body.stream !== 'undefined') {
    body.provider_stream = body.stream;
  }
  // Default model
  // Default model is resolved later (may come from DB)

  // Allow a simplified tools representation from frontend: an array of tool names (strings).
  // Expand into full OpenAI-compatible tool specs using server-side registry.
  try {
    if (Array.isArray(bodyIn.tools) && bodyIn.tools.length > 0 && typeof bodyIn.tools[0] === 'string') {
      const toolSpecs = Array.isArray(helpers.toolSpecs) && helpers.toolSpecs.length > 0
        ? helpers.toolSpecs
        : generateOpenAIToolSpecs();
      const selected = toolSpecs.filter((spec) => bodyIn.tools.includes(spec.function?.name));
      body.tools = selected;
    }
  } catch {
    // ignore expansion errors and let downstream validation handle unexpected shapes
  }
  return body;
}

function normalizeCustomRequestParams(raw) {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }

  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const label = typeof item.label === 'string' ? item.label.trim() : '';
      const id = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : label || `preset-${index + 1}`;
      const params = item.params;
      return {
        id,
        label: label || id,
        params,
      };
    })
    .filter(Boolean);
}

function resolveCustomRequestParams({ userId, customRequestParamsIds }) {
  if (!userId || !Array.isArray(customRequestParamsIds) || customRequestParamsIds.length === 0) {
    return null;
  }
  const setting = getUserSetting(userId, 'custom_request_params');
  if (!setting?.value) return null;
  const presets = normalizeCustomRequestParams(setting.value);
  const mergedParams = {};
  for (const id of customRequestParamsIds) {
    const match = presets.find((preset) => preset.id === id || preset.label === id);
    if (!match || !match.params) continue;
    if (typeof match.params !== 'object' || Array.isArray(match.params)) continue;
    Object.assign(mergedParams, match.params);
  }
  return Object.keys(mergedParams).length > 0 ? mergedParams : null;
}

function validateAndNormalizeReasoningControls(body) {
  // Validate reasoning_effort. Legacy `minimal` passes through. `max` becomes `xhigh`.
  if (body.reasoning_effort) {
    body.reasoning_effort = normalizeReasoningEffort(body.reasoning_effort);
    if (!REASONING_EFFORTS.includes(body.reasoning_effort)) {
      return {
        ok: false,
        status: 400,
        payload: {
          error: 'invalid_request_error',
          message: `Invalid reasoning_effort. Must be one of ${REASONING_EFFORTS.join(', ')}`,
        },
      };
    }
  }

  // Validate and handle verbosity
  if (body.verbosity) {
    const allowedVerbosity = ['low', 'medium', 'high'];
    if (!allowedVerbosity.includes(body.verbosity)) {
      return {
        ok: false,
        status: 400,
        payload: {
          error: 'invalid_request_error',
          message: `Invalid verbosity. Must be one of ${allowedVerbosity.join(', ')}`,
        },
      };
    }
  }

  return { ok: true };
}

function getFlags({ body, provider }) {
  const hasTools = provider.supportsTools() && Array.isArray(body.tools) && body.tools.length > 0;

  // If stream was explicitly set to false, honor it (for backward compatibility and tests)
  // Otherwise, default to true for frontend SSE
  const streamToFrontend = body.stream !== false;

  // Upstream streaming is controlled by provider_stream flag
  const providerStream = body.provider_stream !== false;

  return { hasTools, streamToFrontend, providerStream };
}


// --- Request Context Building ---

async function buildRequestContext(req) {
  const bodyIn = req.body || {};
  const providerId = bodyIn.provider_id || req.header('x-provider-id') || undefined;
  const provider = await createProvider(config, { providerId });

  const toolSpecs = provider.getToolsetSpec({
    generateOpenAIToolSpecs,
    generateToolSpecs,
  }) || [];

  const conversationId = bodyIn.conversation_id || req.header('x-conversation-id');
  const branchId = typeof bodyIn.branch_id === 'string' && bodyIn.branch_id.trim()
    ? bodyIn.branch_id.trim()
    : null;
  const userId = req.user.id; // Guaranteed by authenticateToken middleware
  const sessionId = req.sessionId || null;
  const clientRequestId = req.header('x-client-request-id') || bodyIn.client_request_id || null;

  const body = await sanitizeIncomingBody(bodyIn, {
    toolSpecs,
    conversationId,
    userId,
    sessionId
  });

  const customRequestParamsIds = Object.hasOwn(bodyIn, 'custom_request_params_id')
    ? normalizeCustomRequestParamsIds(bodyIn.custom_request_params_id)
    : undefined;

  if (Array.isArray(customRequestParamsIds) && customRequestParamsIds.length > 0) {
    const customParams = resolveCustomRequestParams({ userId, customRequestParamsIds });
    if (customParams) {
      body.custom_request_params = customParams;
    }
  }

  // Resolve default model from DB-backed provider settings when missing
  if (!body.model) {
    body.model = provider.getDefaultModel();
  }

  const flags = getFlags({ body, provider });

  return {
    bodyIn,
    body,
    provider,
    providerId,
    branchId,
    conversationId,
    userId,
    flags,
    toolSpecs,
    sessionId,
    clientRequestId,
  };
}

// --- Request Validation ---

async function validateRequestContext(context, req) {
  const { body, provider } = context;

  // Validate reasoning controls early and return guard failures
  let validation = validateAndNormalizeReasoningControls(body);
  if (validation.ok && body.custom_request_params) {
    const rejected = provider.getAdapter().rejectedCustomRequestParams?.(body.custom_request_params, body.model) || [];
    if (rejected.length) {
      validation = {
        ok: false,
        status: 400,
        payload: { error: 'invalid_request_error', message: `Custom request parameters not supported for this provider or model: ${rejected.join(', ')}` },
      };
    }
  }

  if (!validation.ok) {
    logger.error({
      msg: 'validation_error',
      error: {
        message: validation.payload.message,
        type: validation.payload.error,
      },
      req: {
        id: req.id,
        method: req.method,
        url: req.url,
        body: req.body,
      },
      validation: {
        status: validation.status,
        payload: validation.payload,
      },
      validationFailure: `${validation.payload.error}: ${validation.payload.message}`,
    });
  }

  return validation;
}

// --- Error Handling Helpers ---

function handleValidationError(res, validation) {
  return res.status(validation.status).json(validation.payload);
}

function handleProxyError(error, req, res, persistence) {
  logger.error({
    msg: 'proxy_error',
    error: {
      message: error.message,
      stack: error.stack,
      name: error.name,
    },
    req: {
      id: req.id,
      method: req.method,
      url: req.url,
      body: req.body,
    },
    proxyError: `${error.name}: ${error.message}`,
  });
  if (persistence && persistence.persist) {
    persistence.markError();
  }
  return res.status(500).json({ error: 'upstream_error', message: error.message });
}

function getIncomingLatestUserMessageId(bodyIn) {
  const messages = Array.isArray(bodyIn?.messages) ? bodyIn.messages : [];
  const latestUser = [...messages].reverse().find((message) => message?.role === 'user');
  if (!latestUser || typeof latestUser !== 'object') return null;

  const candidates = [
    latestUser.id,
    latestUser.uuid,
    latestUser.client_message_id,
    latestUser.clientMessageId,
  ];
  const id = candidates.find((value) => typeof value === 'string' && value.trim());
  return typeof id === 'string' ? id.trim() : null;
}

function isRetryingFailedAssistantTurn({ bodyIn, conversationId, userId, failedAssistant }) {
  const incomingUserMessageId = getIncomingLatestUserMessageId(bodyIn);
  if (!incomingUserMessageId || !failedAssistant?.seq) return false;

  try {
    const previousUser = getPreviousUserMessage({
      conversationId,
      beforeSeq: failedAssistant.seq,
      userId,
    });
    if (!previousUser) return false;

    const previousIds = [
      previousUser.client_message_id,
      previousUser.id != null ? String(previousUser.id) : null,
    ].filter(Boolean);

    return previousIds.includes(incomingUserMessageId);
  } catch (error) {
    logger.warn('[openaiProxy] Failed to inspect previous user message for error recovery:', error?.message || error);
    return false;
  }
}

function validateConversationErrorState({ context }) {
  const { conversationId, userId, bodyIn } = context;
  if (!conversationId || !userId) return null;

  const conversation = getConversationById({ id: conversationId, userId });
  if (!conversation) return null;

  const lastMessage = getLastMessage({ conversationId });
  const isAssistantError = lastMessage?.role === 'assistant' && lastMessage?.status === 'error';
  if (!isAssistantError) return null;

  if (isRetryingFailedAssistantTurn({ bodyIn, conversationId, userId, failedAssistant: lastMessage })) {
    // Detect retry of failed turn and signal to persistence that this should overwrite, not branch
    context.retryOfErroredAssistant = true;
    return null;
  }

  return {
    status: 409,
    payload: {
      error: 'conversation_in_error_state',
      message: 'Regenerate the failed response or edit the previous message before sending a new message.',
    },
  };
}

// --- Handler Execution ---

async function handleRequest(context, req, res) {
  const { body, bodyIn, flags, provider, providerId, persistence, userId, abortContext } = context;

  if (bodyIn?.parent_conversation_id && Array.isArray(bodyIn.messages)) {
    const summarized = bodyIn.messages.map((msg) => ({
      role: msg?.role,
      id: msg?.id,
      contentLen:
        typeof msg?.content === 'string'
          ? msg.content.length
          : Array.isArray(msg?.content)
            ? msg.content.length
            : 0,
    }));
    logger.debug('[openaiProxy] comparison request message history', {
      parentConversationId: bodyIn.parent_conversation_id,
      count: summarized.length,
      summary: summarized,
    });
  }

  // Every chat completion is a host-managed agent turn, with or without tools: agent-core
  // runs it and replies as SSE or one JSON body. There is no second loop (see docs/agent-harness-event-mapping.md).
  const args = { body, bodyIn, config, res, req, persistence, provider, userId, abortContext };
  if (req.header('x-agent-wire') !== undefined) return handleTurnWireHarness(args);
  return flags.streamToFrontend ? handleTurnStreamingHarness(args) : handleTurnJsonHarness(args);
}

async function executeRequestHandler(context, req, res) {
  // Persistence setup
  const persistence = new SimplifiedPersistence(config);
  const sessionId = req.sessionId;
  const userId = context.userId; // Use userId from context

  const onTitleGenerated = (newTitle) => {
    // Only send if the stream is established and active
    if (!res.writableEnded && res.headersSent) {
      const conversationMeta = getConversationMetadata(persistence);
      if (conversationMeta) {
        // A wire reply carries only wire envelopes as unnamed events; ChatForge metadata is named.
        const eventName = req.header('x-agent-wire') !== undefined ? 'event: chatforge-conversation\n' : '';
        writeAndFlush(res, `${eventName}data: ${JSON.stringify(conversationMeta)}\n\n`);
      }
    }
  };

  if (context.branchId && context.conversationId) {
    const branch = getConversationBranch({
      conversationId: context.conversationId,
      branchId: context.branchId,
      userId,
    });
    if (!branch) {
      return res.status(404).json({ error: 'not_found', message: 'Branch not found' });
    }
  }

  const errorStateValidation = validateConversationErrorState({ context });
  if (errorStateValidation) {
    return res.status(errorStateValidation.status).json(errorStateValidation.payload);
  }

  // Opt-in agent-wire output. Refuse an unknown version before anything is saved, never answer in another format.
  const wireVersion = req.header('x-agent-wire');
  if (wireVersion !== undefined && (wireVersion !== '2' || !context.flags.streamToFrontend)) {
    return res.status(400).json({
      error: 'unsupported_wire_version',
      message: 'x-agent-wire supports version 2 on streaming requests only',
    });
  }

  const initResult = await persistence.initialize({
    conversationId: context.conversationId,
    branchId: context.branchId,
    sessionId,
    userId, // Pass user context to persistence
    req,
    bodyIn: context.bodyIn,
    retryOfErroredAssistant: context.retryOfErroredAssistant,
    onTitleGenerated
  });

  // Handle persistence validation errors
  if (initResult.error) {
    return res.status(initResult.error.statusCode).json({
      error: initResult.error.type,
      message: initResult.error.message,
      details: initResult.error.details,
    });
  }

  // Add persistence to context for the unified handler
  let abortContext = null;
  if (context.clientRequestId && context.flags.streamToFrontend) {
    const controller = new AbortController();
    const cancelState = { cancelled: false };
    const registered = registerStreamAbort(context.clientRequestId, {
      controller,
      cancelState,
      userId,
    });
    if (!registered) {
      return res.status(409).json({
        error: 'conflict',
        message: 'A request with this client_request_id is already in progress',
      });
    }
    abortContext = {
      requestId: context.clientRequestId,
      signal: controller.signal,
      cancelState,
    };
  }

  const contextWithPersistence = { ...context, persistence, abortContext };

  try {
    const result = await handleRequest(contextWithPersistence, req, res);

    // After successful response, update usage tracking for system prompts
    if (userId && context.conversationId && persistence.persist) {
      try {
        const { updateUsageAfterSend } = await import('./promptService.js');
        const inlineOverride = null; // No longer sending inline override separately
        await updateUsageAfterSend(
          context.conversationId,
          { userId, sessionId: context.sessionId || null },
          inlineOverride
        );
      } catch (error) {
        // Don't fail the request if usage tracking fails
        logger.warn('[openaiProxy] Failed to update prompt usage:', error.message);
      }
    }

    return result;
  } finally {
    if (abortContext?.requestId) {
      unregisterStreamAbort(abortContext.requestId);
    }
    if (persistence) {
      persistence.cleanup();
    }
  }
}

export async function proxyOpenAIRequest(req, res) {
  let context;
  try {
    context = await buildRequestContext(req);
    const validation = await validateRequestContext(context, req);
    if (!validation.ok) return handleValidationError(res, validation);

    return await executeRequestHandler(context, req, res);
  } catch (error) {
    return handleProxyError(error, req, res, context?.persistence);
  } finally {
    // Persistence cleanup is handled within executeRequestHandler
  }
}

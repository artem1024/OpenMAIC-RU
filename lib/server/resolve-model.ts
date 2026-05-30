/**
 * Shared model resolution utilities for API routes.
 *
 * Extracts the repeated parseModelString → resolveApiKey → resolveBaseUrl →
 * resolveProxy → getModel boilerplate into a single call.
 */

import type { NextRequest } from 'next/server';
import { getModel, parseModelString, type ModelWithInfo } from '@/lib/ai/providers';
import {
  resolveApiKey,
  resolveBaseUrl,
  resolveProxy,
  getServerProviders,
} from '@/lib/server/provider-config';
import { validateUrlForSSRFSync } from '@/lib/server/ssrf-guard';
import { isManagedProviderMode, logManagedModeBypass } from '@/lib/server/managed-mode';
import { createLogger } from '@/lib/logger';

const log = createLogger('ResolveModel');

export interface ResolvedModel extends ModelWithInfo {
  /** Original model string (e.g. "openai/gpt-4o-mini") */
  modelString: string;
  /** Resolved provider ID (e.g. "openai", "ollama") */
  providerId: string;
  /** Effective API key after server-side fallback resolution */
  apiKey: string;
}

/**
 * Resolve a language model from explicit parameters.
 *
 * Use this when model config comes from the request body.
 */
export function resolveModel(params: {
  modelString?: string;
  apiKey?: string;
  baseUrl?: string;
  providerType?: string;
}): ResolvedModel {
  const managed = isManagedProviderMode();
  const serverDefault = process.env.DEFAULT_MODEL || '';

  // In managed mode, restrict client-supplied model:
  //   * If client did not supply a model → use serverDefault.
  //   * If client supplied a model with the SAME providerId as serverDefault →
  //     allow it (e.g. server uses "openai:llm" and client requests
  //     "openai:llm-flash" — both go through the same server-configured
  //     openai-compatible endpoint, so apiKey/baseUrl are not affected).
  //     This is the route used by osvaivai's model_router (backend/app/services/
  //     model_router.py) to switch between Gemini 3.1 Pro / 3.5 Flash / 3 Flash
  //     aliases that all live behind the same LiteLLM gateway.
  //   * If client supplied a model with a DIFFERENT providerId → reject and
  //     fall back to serverDefault. Switching providerId would require
  //     server-configured credentials for that other provider, which managed
  //     mode does not expose to the client.
  let modelString: string;
  if (managed && serverDefault) {
    const clientModel = params.modelString;
    if (clientModel && clientModel !== serverDefault) {
      const clientProvider = parseModelString(clientModel).providerId;
      const serverProvider = parseModelString(serverDefault).providerId;
      if (clientProvider === serverProvider) {
        // Same provider, but if the server publishes a model allow-list for it,
        // the client model must be in that list. Otherwise the alias may not
        // exist in the upstream gateway (e.g. stale "openai:gpt-5.2" persisted
        // in a browser when the gateway only knows "llm"/"llm-flash"), which
        // would 500 the route. Coerce unknown aliases to serverDefault.
        const allowed = getServerProviders()[serverProvider]?.models;
        const clientModelId = parseModelString(clientModel).modelId;
        if (allowed?.length && !allowed.includes(clientModelId)) {
          log.warn('Client model not in server allow-list, coercing to default', {
            clientModel,
            serverDefault,
            allowed,
          });
          modelString = serverDefault;
        } else {
          log.info('Client model accepted in managed mode (same provider)', {
            clientModel,
            serverDefault,
          });
          modelString = clientModel;
        }
      } else {
        log.warn('Client model overridden in managed mode (different provider)', {
          clientModel,
          serverDefault,
          clientProvider,
          serverProvider,
        });
        modelString = serverDefault;
      }
    } else {
      modelString = serverDefault;
    }
  } else {
    modelString = params.modelString || serverDefault || 'gpt-4o-mini';
  }

  const { providerId, modelId } = parseModelString(modelString);

  // In managed mode, ignore any client-supplied credentials.
  // Server-configured providers are authoritative.
  //
  // SSRF validation applies only to client-supplied base URLs.
  // Server-configured URLs (e.g. OLLAMA_BASE_URL from env/YAML) flow through
  // resolveBaseUrl() and bypass this check — they're trusted by the operator.
  let clientBaseUrl = params.baseUrl || undefined;
  let clientApiKey = params.apiKey || undefined;

  if (managed && (clientBaseUrl || clientApiKey)) {
    logManagedModeBypass({
      route: 'resolveModel',
      header: clientBaseUrl ? 'baseUrl' : 'apiKey',
      value: clientBaseUrl || clientApiKey,
    });
    clientBaseUrl = undefined;
    clientApiKey = undefined;
  }


  if (clientBaseUrl && process.env.NODE_ENV === 'production') {
    const ssrfError = validateUrlForSSRFSync(clientBaseUrl);
    if (ssrfError) {
      throw new Error(ssrfError);
    }
  }

  const apiKey = clientBaseUrl
    ? clientApiKey || ''
    : resolveApiKey(providerId, clientApiKey || '');
  const baseUrl = clientBaseUrl ? clientBaseUrl : resolveBaseUrl(providerId, params.baseUrl);
  const proxy = resolveProxy(providerId);
  const { model, modelInfo } = getModel({
    providerId,
    modelId,
    apiKey,
    baseUrl,
    proxy,
    providerType: params.providerType as 'openai' | 'anthropic' | 'google' | undefined,
  });

  return { model, modelInfo, modelString, providerId, apiKey };
}

/**
 * Resolve a language model from standard request headers.
 *
 * Reads: x-model, x-api-key, x-base-url, x-provider-type
 * Note: requiresApiKey is derived server-side from the provider registry,
 * never from client headers, to prevent auth bypass.
 */
export function resolveModelFromHeaders(req: NextRequest): ResolvedModel {
  // In managed mode, strip provider credentials from headers.
  const managed = isManagedProviderMode();
  const clientApiKey = req.headers.get('x-api-key') || undefined;
  const clientBaseUrl = req.headers.get('x-base-url') || undefined;

  if (managed && (clientApiKey || clientBaseUrl)) {
    logManagedModeBypass({
      route: 'resolveModelFromHeaders',
      header: clientBaseUrl ? 'x-base-url' : 'x-api-key',
      value: clientBaseUrl || clientApiKey,
    });
  }

  return resolveModel({
    modelString: req.headers.get('x-model') || undefined,
    apiKey: managed ? undefined : clientApiKey,
    baseUrl: managed ? undefined : clientBaseUrl,
    providerType: req.headers.get('x-provider-type') || undefined,
  });
}

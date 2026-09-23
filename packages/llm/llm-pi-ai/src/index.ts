/**
 * Generic pi-ai-backed LLM adapter plugin. One plugin instance owns a dict of
 * provider routes; a route naming an installed pi-ai provider inherits that
 * provider's endpoint, protocol, and model catalog as defaults, and a route
 * pi-ai does not ship is declared outright. Profile facts resolve per request
 * over the optional `llm-pi-ai` user-settings section and the optional
 * credential seam, so a changed key, endpoint, model, or knob reaches the next
 * request without a restart; a changed *route set* (or a route's
 * registration-captured retry policy) re-registers the same adapter instance
 * in place.
 *
 * ```yaml
 * - id: llm
 *   name: '@deepseek-ai/dsh-llm-pi-ai'
 *   config:
 *     providers:
 *       # Catalog route: everything but the credential comes from pi-ai.
 *       openai:
 *         apiKeyEnv: OPENAI_API_KEY
 *         retryPolicy:
 *           mode: normal
 *           maxRetries: 2
 *       # Catalog route with the catalog narrowed and one capacity corrected.
 *       anthropic:
 *         apiKeyEnv: ANTHROPIC_API_KEY
 *         models:
 *           - id: claude-sonnet-4-6
 *             contextWindow: 200000
 *       # Second account on an installed provider's service, under its own key.
 *       opencode-go-2:
 *         catalog: opencode-go
 *         apiKeyEnv: OPENCODE_GO_2_API_KEY
 *       # Gateway serving whatever its own /models listing names.
 *       acme-listed:
 *         apiKeyEnv: ACME_GATEWAY_API_KEY
 *         api: openai-completions
 *         baseURL: https://listed.acme.example/v1
 *         followModelListing: true
 *       # Hand-declared route: pi-ai ships nothing under this key.
 *       acme-gateway:
 *         displayName: Acme Gateway
 *         apiKeyEnv: ACME_GATEWAY_API_KEY
 *         api: openai-completions
 *         baseURL: https://gateway.acme.example/v1
 *         # Reasoning dialect for a URL pi-ai cannot recognize.
 *         compat:
 *           thinkingFormat: deepseek
 *         models:
 *           - id: acme-large
 *             name: Acme Large
 *             contextWindow: 65536
 *             maxTokens: 4096
 *           - id: acme-think
 *             name: Acme Think
 *             contextWindow: 262144
 *             maxTokens: 32768
 *             # key = selectable level, value = wire spelling; only off may
 *             # leave the value empty (the protocol's own off instruction).
 *             reasoningEfforts:
 *               off:
 *               high: high
 *               max: ultra
 * ```
 *
 * A composition layer that adds a route without restating this dict writes a
 * row of `@deepseek-ai/dsh-llm-pi-ai/provider` instead: its config is the route
 * key in `provider` and the profile fields beside it. This plugin serves the
 * routes of those rows together with the dict's. Of the declarations that name
 * one route, the one that comes last in the composed entry list is in effect,
 * and the dict takes the position of this plugin's row, so a row that a home
 * patch adds replaces the dict entry of the same route.
 *
 * ```yaml
 * - id: llm-pi-ai-team-gateway
 *   name: '@deepseek-ai/dsh-llm-pi-ai/provider'
 *   config:
 *     provider: team-gateway
 *     displayName: Team Gateway
 *     apiKeyEnv: TEAM_GATEWAY_API_KEY
 *     api: openai-completions
 *     baseURL: https://gateway.team.example/v1
 *     models:
 *       - id: team-large
 * ```
 *
 * @module @deepseek-ai/dsh-llm-pi-ai
 */
import type {} from '@deepseek-ai/dsh-settings'

import type {} from '@deepseek-ai/cordis-plugin-loader'

import type { Context } from '@deepseek-ai/cordis'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import type { ApiKeyRejection } from '@deepseek-ai/dsh-credentials'
import { INVALID_CREDENTIAL_CODE, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { AdapterRegistrationHandle, DirectoryRegistrationHandle, LlmConfigurableProvider } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { PiAiAdapter } from './adapter.ts'
import { authContextFrom, credentialStoreFrom } from './auth.ts'
import { catalogModels, catalogProvider, catalogProviderIds } from './catalog.ts'
import { mapCatalogOverlay } from './catalog-overlay.ts'
import type { CatalogModel } from './catalog-overlay.ts'
import { catalogSnapshotPath, startCatalogRefresh } from './catalog-sync.ts'
import type { CatalogRefreshHandle } from './catalog-sync.ts'
import { assertServiceable, catalogOverlaySource, Config, resolveProfiles } from './config.ts'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { discoverModels, requestEndpointListing } from './discovery.ts'
import type { StoredModelDiscoveryProfile } from './discovery.ts'
import { registerPiAiFlows } from './login.ts'
import { ModelListingCache } from './model-listing.ts'
import type { ListedModel } from './model-listing.ts'
import { providerDefaultsOf } from './provider-data.ts'
import { PiAiProviderRegistry, routesInEffect } from './registry.ts'
import type { PiAiRowRoutes } from './registry.ts'
import type { PiAiRequestHeaderContext } from './types.ts'

export { PiAiAdapter } from './adapter.ts'
export type { PiAiAdapterOptions } from './adapter.ts'
export type { PiAiRequestHeaderContext } from './types.ts'
export { Config } from './config.ts'
export type {
  Options,
  PiAiCatalogOverlayConfig,
  PiAiCompatProfile,
  PiAiModality,
  PiAiModelOverride,
  PiAiModelProfile,
  PiAiProviderProfile,
  PiAiReasoningEfforts,
  PiAiThinkingFormat,
  ProviderRowConfig,
  ResolvedPiAiProviderProfile,
} from './config.ts'
export type { PiAiProviderRegistration, PiAiProviders } from './registry.ts'
export { supportedProtocols } from './provider.ts'

export const name = 'llm-pi-ai'
export const inject = ['llm']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Prepare headers for one pi-ai inference call, excluding model discovery.
     * Listeners run synchronously and must call next(); they may edit only the
     * request-owned headers and must not retain them. Throws fail the call with
     * REQUEST_HEADERS before inference I/O. Harness attribution wins afterward.
     * Non-TypeError messages are user-visible and must exclude secrets. TypeError
     * details and non-Error values are replaced with safe guidance.
     * @mode waterfall
     * @param request - immutable routing metadata from the exact prepared call.
     * @param headers - fresh profile headers, plus `x-opencode-session` on an OpenCode gateway route, shared only within this dispatch.
     * @param next - continue header preparation through the remaining listeners.
     * @returns headers passed to pi-ai after Harness attribution is applied.
     */
    'llm-pi-ai/request-headers'(request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers): Headers
  }
}

const NS = 'llm-pi-ai'

/**
 * The registry captures these per route; a change here must re-register.
 * Sorted by provider so a settings document that merely reorders its keys is
 * not mistaken for a route change.
 */
function registrationFacts(profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>): unknown {
  return [...profiles.entries()]
    // `displayName` rides along because the registry hands it to every selector
    // through `providerInfo()`: a rename that did not re-register would leave
    // the old label showing until some unrelated fact happened to change.
    .map(([provider, profile]) => ({
      provider,
      displayName: profile.displayName,
      retryPolicy: profile.retryPolicy,
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider))
}

/**
 * The configurable-provider directory: every installed catalog route, plus
 * every route the current profiles declare. A hand-declared route has no
 * catalog entry, so without this union it would have no settings address and
 * configuration surfaces could neither show nor edit it. A route that a
 * provider row serves is addressed by that row, whose whole config section is
 * the profile; every other route by its entry of this plugin's dict, where a
 * configuration surface adds a catalog route. A catalog route also
 * carries its catalog endpoint and native authentication, which a settings
 * editor shows while the profile leaves the endpoint or the credential
 * reference unset.
 * @param profiles - the currently resolved provider profiles.
 * @param rows - entry id of the provider row in effect for each route that one serves.
 * @param settingsNs - entry id of this plugin's row.
 * @returns the directory entries in catalog order, declared routes last.
 */
function directoryEntries(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  rows: ReadonlyMap<string, string>,
  settingsNs: string,
): LlmConfigurableProvider[] {
  const entries = new Map<string, LlmConfigurableProvider>()
  const declare = (provider: string, displayName: string, error?: string): void => {
    const installed = catalogProvider(provider)
    const row = rows.get(provider)
    entries.set(provider, {
      provider,
      displayName,
      ...row === undefined ? { settingsNs, settingsPath: ['providers', provider] } : { settingsNs: row, settingsPath: [] },
      // Membership of the installed catalog, not of the settings document:
      // narrowing a shipped provider's models stores a profile too, and that
      // route is still one pi-ai knows.
      declared: installed === undefined,
      ...installed === undefined ? {} : providerDefaultsOf(installed),
      ...error === undefined ? {} : { error },
    })
  }
  for (const provider of catalogProviderIds()) declare(provider, provider)
  for (const [provider, profile] of profiles) declare(provider, profile.displayName, profile.catalogError)
  return [...entries.values()]
}

/**
 * The overlay field of plain `Options`: an unset section is omitted
 * rather than stated as `undefined`.
 * @param section - the live overlay section.
 * @returns a detached copy of the section, or no field when it is unset.
 */
function overlayOption(section: Config['catalogOverlay']): Pick<import('./config.ts').Options, 'catalogOverlay'> {
  const overlay = section.get()
  return overlay === undefined ? {} : { catalogOverlay: structuredClone(overlay) }
}

/** Register one generic pi-ai adapter for the routes of its dict and of the provider rows. */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const settingsNs = ctx.fiber.entry?.options.id ?? NS
  let lastRaw: ReturnType<Config['providers']['get']> | undefined
  let memoized: ReadonlyMap<string, ResolvedPiAiProviderProfile> | undefined
  /**
   * Models the loaded directory supplies that the installed catalog does not
   * describe, by route. Absent until a snapshot loads, and for a route the
   * directory says nothing about.
   */
  let overlay: ReadonlyMap<string, readonly CatalogModel[]> | undefined
  /** The overlay's identity, so a snapshot that changes nothing re-registers nothing. */
  let overlayFacts: unknown
  /**
   * The running directory refresh, restarted whenever the overlay section
   * changes. Declared with the other live state because the adapter's explicit
   * refresh reaches it through a closure built before the section is read.
   */
  let refresh: CatalogRefreshHandle | undefined
  /** This route's overlay entries, which the resolver merges under the installed catalog. */
  const overlayFor = (provider: string): readonly CatalogModel[] | undefined => overlay?.get(provider)
  /** Listing caches of the routes that follow their endpoint's model listing, by route. */
  const listings = new Map<string, ModelListingCache>()
  /** A following route's last good listing, which the resolver reads in place of a fixed list. */
  const listingFor = (provider: string): readonly ListedModel[] | undefined => listings.get(provider)?.current()
  /**
   * The resolved profiles of this row's own dict, memoized by the raw
   * snapshot's identity.
   *
   * Catalog diagnostics stay in the snapshot beside serviceable models, so
   * stored configuration remains visible after an installed catalog changes.
   * Scalar configuration errors still reject resolution. Loading an overlay
   * drops the memo so every route re-resolves against it.
   */
  const own = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => {
    const raw = config.providers.get()
    if (raw === lastRaw && memoized !== undefined) return memoized
    const next = resolveProfiles(
      structuredClone(raw) as import('./config.ts').Options['providers'],
      'deferred',
      overlayFor,
      listingFor,
    )
    lastRaw = raw
    memoized = next
    return next
  }
  own()
  /** Routes of the provider rows, replaced as one value whenever a row registers, changes, moves, or is withdrawn. */
  let rows: PiAiRowRoutes = { before: new Map(), after: new Map() }
  let laid: { own: ReturnType<typeof own>; rows: PiAiRowRoutes; routes: ReturnType<typeof routesInEffect> } | undefined
  /**
   * The routes in effect over the dict and the provider rows, memoized by the
   * identities of both — which is also what makes the adapter's own snapshot
   * stable across operations that observe no change.
   */
  const routes = (): ReturnType<typeof routesInEffect> => {
    const dict = own()
    if (laid?.own !== dict || laid.rows !== rows) laid = { own: dict, rows, routes: routesInEffect(dict, rows) }
    return laid.routes
  }
  const profiles = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => routes().profiles
  ctx.on('internal/config', (fiber, next) => {
    const raw: unknown = next()
    if (fiber !== ctx.fiber) return raw
    const candidate = Config(raw as import('./config.ts').Options)
    assertServiceable(
      {
        providers: structuredClone(candidate.providers.get()),
        ...overlayOption(candidate.catalogOverlay),
      } as import('./config.ts').Options,
      {
        providers: structuredClone(config.providers.get()),
        ...overlayOption(config.catalogOverlay),
      } as import('./config.ts').Options,
    )
    return raw
  })

  const resolveApiKey = async (
    provider: string,
    profile: ResolvedPiAiProviderProfile,
  ): Promise<string | undefined> => {
    const ref = profile.apiKeyEnv
    // Only a profile that names no credential at all defers to pi-ai's
    // provider-native discovery. Once one is named, a miss must fail loud:
    // handing pi-ai `undefined` would let it pick up an unrelated ambient key
    // (OPENAI_API_KEY and friends), billing another tenant for a request the
    // deployment meant to authenticate differently.
    if (ref === undefined) return undefined
    const credentials = ctx.get('credentials')
    const hit = credentials !== undefined
      ? (await credentials.resolve(ref))?.value
      // Without the seam the environment is the whole credential plane.
      : launchEnvironmentOf(ctx).get(ref)?.value
    if (hit !== undefined && hit.length > 0) {
      // A stored key picks up surrounding whitespace, which is trimmed. Any other defect fails here, where the
      // reference to fix can be named, instead of inside `fetch`.
      const checked = normalizeApiKey(hit)
      if (checked.ok) return checked.value
      // The key never enters the text. The Models page is named as its usual writer; a hand-edited `.env` or a shell
      // export can supply the same value.
      const defect: Record<ApiKeyRejection, string> = {
        empty: `is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`,
        illegalCharacters: 'contains characters no HTTP header can carry;'
          + ` set ${ref} to the raw key alone (the web Models page writes it)`,
      }
      throw new LlmError(`llm-pi-ai: the API key resolved from ${ref} ${defect[checked.reason]}`, INVALID_CREDENTIAL_CODE)
    }
    throw new LlmError(
      `llm-pi-ai: no credential for provider route "${provider}"; its profile resolves ${ref}, which is not`
      + ` set — store ${ref} through the credentials service (the web Models page writes it) or export it,`
      + ' and remove apiKeyEnv only if this provider should authenticate from pi-ai\'s own environment discovery',
      'MISSING_CREDENTIAL',
    )
  }

  /**
   * Bring one route's listing current, creating its cache on first use. A
   * changed listing drops the profile memo, so the next operation resolves the
   * route against it, and tells every surface to reload the route's models.
   * A route whose credential does not resolve is not listed: the operation
   * that follows reports that failure through its own credential resolution.
   */
  const prepareListing = async (
    provider: string,
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<void> => {
    const profile = profiles().get(provider)
    const settings = profile?.modelListing
    if (profile === undefined || settings === undefined) return
    let cache = listings.get(provider)
    if (cache === undefined) {
      cache = new ModelListingCache({
        load: (endpoint, apiKey, signal) => requestEndpointListing({
          baseURL: endpoint.baseURL,
          api: endpoint.api,
          ...apiKey === undefined ? {} : { apiKey },
          headers: profiles().get(provider)?.headers,
          signal,
        }),
        now: () => Date.now(),
        warn: (message) => { ctx.logger.warn(message) },
        changed: () => {
          memoized = undefined
          ctx.emit('llm/models-updated', provider)
        },
      })
      listings.set(provider, cache)
    }
    let apiKey: string | undefined
    try {
      apiKey = await resolveApiKey(provider, profile)
    } catch (unresolved) {
      // The operation that follows resolves the same credential and reports this failure itself.
      void unresolved
      return
    }
    await cache.access(settings, apiKey, options)
  }
  /** Dispose the caches of routes that no longer follow a listing. */
  const pruneListings = (): void => {
    const current = profiles()
    for (const [provider, cache] of listings) {
      if (current.get(provider)?.modelListing !== undefined) continue
      listings.delete(provider)
      void cache.dispose()
    }
  }
  ctx.effect(() => () => Promise.all([...listings.values()].map(cache => cache.dispose())).then(() => {}))

  // One store and one ambient context for the whole plugin instance: both read
  // through `ctx` per call, so they stay correct across the collection rebuilds
  // a configuration change causes, and a sign-in survives one.
  const auth = { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) }
  const adapter = new PiAiAdapter({
    profiles,
    resolveApiKey,
    auth,
    prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(
        `llm-pi-ai: unusable replay state on assistant history for route "${provider}/${model}";`
        + ` sending that message as provider-neutral content (${reason})`,
      )
    },
    onThinkingOmitted: ({ provider, model, count }) => {
      ctx.logger.debug(`llm-pi-ai: omitted stale thinking from ${count} assistant message(s) for route "${provider}/${model}"`)
    },
    // A surface's explicit refresh fetches the directory and every followed
    // listing now; with neither configured, the adapter's refresh settles at once.
    refreshModelCatalog: async () => {
      await Promise.all([
        refresh?.refresh(),
        ...[...profiles().keys()].map(provider => prepareListing(provider, { refresh: true })),
      ])
    },
    prepareModels: (provider, signal) => prepareListing(provider, signal === undefined ? {} : { signal }),
  })
  // Independent of the route set: signing in is what makes a route worth
  // adding, so the flows are offered before any profile names their provider.
  // Scoped to the authorization seam rather than injected outright, because a
  // composition without it (headless, ACP) simply has no surface to sign in
  // from, while everything else this plugin does still works.
  ctx.inject(['authorization'], (authorized) => { registerPiAiFlows(authorized, auth) })
  // The full installed catalog is configurable from the moment the plugin
  // mounts — dormant or not — so configuration surfaces can offer every
  // pi-ai provider before any route exists. Hand-declared routes join it as
  // profiles appear, and leave with them.
  let directory: DirectoryRegistrationHandle | undefined
  let directoryFacts: unknown
  const ensureDirectory = (): void => {
    const entries = directoryEntries(profiles(), routes().rows, settingsNs)
    if (deepEqualJson(entries, directoryFacts)) return
    // Atomic replace, never dispose-then-register: a route another adapter
    // family already declares (a profile keyed `deepseek-official`) would
    // otherwise leave this plugin's whole directory withdrawn and the Models
    // page empty. The candidate set is validated first, so a collision keeps
    // the previous entries serving and only costs a diagnostic.
    if (directory === undefined) {
      directory = ctx.llm.registerConfigurableProviders(entries)
    } else {
      directory.replace(entries)
    }
    directoryFacts = entries
  }
  ensureDirectory()
  /**
   * Adopt one directory snapshot: map it onto the installed catalog, then let
   * every route resolve again against it. The routes, their names, and their
   * retry policies do not depend on the model list, so the registration and the
   * configurable-provider directory stand; dropping the memo is what makes the
   * next operation resolve every route with the models the overlay adds.
   */
  const adoptSnapshot = (document: unknown): void => {
    const mapped = mapCatalogOverlay(document, catalogProviderIds(), catalogModels)
    const facts = [...mapped.models.entries()]
    if (deepEqualJson(facts, overlayFacts)) return
    overlayFacts = facts
    overlay = mapped.models
    memoized = undefined
    const added = facts.reduce((total, [, models]) => total + models.length, 0)
    const skipped = Object.entries(mapped.skipped)
      .flatMap(([reason, count]) => count === 0 ? [] : [`${reason}=${count}`])
    ctx.logger.info(
      `llm-pi-ai: catalog overlay adds ${added} model(s) across ${mapped.models.size} route(s)`
      + (skipped.length === 0 ? '' : `; skipped ${skipped.join(', ')}`),
    )
  }
  /**
   * Restart the directory refresh whenever the overlay section changes. The
   * snapshot it loads is adopted through {@link adoptSnapshot}, so an overlay
   * never has to be configured before settings supply one.
   */
  let refreshFacts: unknown
  const ensureCatalogRefresh = (): void => {
    const source = catalogOverlaySource(overlayOption(config.catalogOverlay))
    if (deepEqualJson(source, refreshFacts)) return
    refreshFacts = source
    void refresh?.dispose()
    if (source === undefined) {
      // Removing the section removes what it fetched: every route falls back to
      // the installed catalog rather than keeping a snapshot nothing refreshes.
      refresh = undefined
      overlay = undefined
      overlayFacts = undefined
      memoized = undefined
      return
    }
    refresh = startCatalogRefresh({
      source,
      cachePath: catalogSnapshotPath(),
      onSnapshot: adoptSnapshot,
      logger: ctx.logger,
    })
  }
  ctx.effect(function* () {
    // A stored section this build cannot fetch from leaves the overlay off
    // rather than failing the routes beside it.
    try {
      ensureCatalogRefresh()
    } catch (error) {
      ctx.logger.error('llm-pi-ai: leaving the model directory overlay off')
      ctx.logger.error(error)
    }
    yield () => refresh?.dispose()
  })
  /** Host-owned request inputs for discovery of one configured route. */
  const storedDiscoveryProfile = (
    provider: string | undefined,
  ): StoredModelDiscoveryProfile | undefined => {
    if (provider === undefined) return undefined
    const profile = profiles().get(provider)
    if (profile === undefined) return undefined
    return {
      headers: profile.headers,
      resolveApiKey: () => resolveApiKey(provider, profile),
    }
  }
  // Interrogating an endpoint is a configuration-time action over a draft, so
  // it is offered for the whole namespace rather than per route: the provider
  // a surface is adding does not exist yet. The draft is the whole request
  // except the stored credential and deployment-owned headers: the curated UI
  // accepts neither, so an already-configured route supplies both inside the
  // Host rather than widening the discovery request.
  ctx.llm.registerModelDiscovery(settingsNs, (request, signal) => discoverModels(
    { ...request, ...signal === undefined ? {} : { signal } },
    () => storedDiscoveryProfile(request.provider),
    overlayFor,
  ))
  // Route effects bind to this apply fiber via the stable `ctx` reference,
  // even when a provider row's registration causes the swap. A bare
  // mount (zero routes) is the dormant posture: nothing registers until a
  // settings section or a provider row supplies a profile, and routes drop
  // when both are empty.
  let registration: AdapterRegistrationHandle | undefined
  let registeredFacts: unknown
  const ensureRegistrationFacts = (): void => {
    const facts = registrationFacts(profiles())
    if (deepEqualJson(facts, registeredFacts)) return
    // The registry captures the route set and each route's retry policy at
    // registration, so a change to either must re-register. The swap is
    // atomic (same adapter instance, validated before anything moves): a
    // conflicting route leaves the previous routes serving requests, and
    // `registeredFacts` only advances once the registry actually holds the
    // new set — so returning to a working configuration always re-applies.
    const routes = [...profiles().keys()]
    if (registration === undefined) {
      // Dormant bare mount: nothing is registered until a section or a
      // provider row supplies a profile, and without either it stays that way.
      if (routes.length === 0) {
        registeredFacts = facts
        return
      }
      registration = ctx.llm.registerAdapter(routes, adapter)
    } else {
      registration.replace(routes)
    }
    registeredFacts = facts
  }
  ensureRegistrationFacts()

  ctx.on('loader/volatile-update', () => {
    try { ensureRegistrationFacts(); ensureDirectory(); pruneListings() }
    catch (error) {
      ctx.logger.error('llm-pi-ai: configuration conflicts with an existing provider route')
      ctx.logger.error(error)
    }
    // The overlay section is a live setting like the routes: a section that
    // appears starts a refresh, one that changes retargets it, and one that
    // is removed stops it and drops the overlay with it.
    try { ensureCatalogRefresh() }
    catch (error) {
      ctx.logger.error('llm-pi-ai: keeping the previous model directory overlay after a refused update')
      ctx.logger.error(error)
    }
  })

  // Provides `ctx.piAiProviders` for as long as this row runs.
  new PiAiProviderRegistry(ctx, (next) => {
    const previous = rows
    rows = next
    try {
      ensureRegistrationFacts()
      ensureDirectory()
    } catch (error) {
      // The row whose change conflicts with another adapter's route fails alone; every other route keeps serving.
      rows = previous
      ensureRegistrationFacts()
      ensureDirectory()
      throw error
    }
  })
}

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type {
  ClientCommand,
  ClientHello,
  HubEventAcknowledgement,
  InventoryReport,
  PluginConfig,
  PluginSyncAcknowledgement,
  ExecutionFrame,
} from "../protocol/index.js";

/** Principal is opaque: the Hub never serializes it or derives it from client input. */
export type HubAuthorizer<Principal> = (
  token: string,
  request: IncomingMessage,
) => Promise<Principal | null>;
export interface HubClientRegistration<Principal> {
  principal: Principal;
  clientId: ClientHello["clientId"];
  protocolVersion: ClientHello["protocolVersion"];
  /** Optional display name from client.hello; absent means "show clientId". */
  name?: ClientHello["name"];
}
export interface HubClientRecord {
  clientId: string;
  /** Latest display name reported by the client, when it provided one. */
  name?: string;
  /** Host-issued stable opaque key, unique per authorized owner/client pair. Never on wire. */
  connectionKey: string;
}
export interface HubHeartbeat<Principal> {
  principal: Principal;
  clientId: string;
  name?: string;
}
export interface HubOfferInput<Principal> {
  principal: Principal;
  targetClientId: string;
  command: ClientCommand;
}
export interface StoredOffer {
  offerId: string;
  targetClientId: string;
  /** Must match the target's registerClient key. Never on wire. */
  connectionKey: string;
  command: ClientCommand;
}
export interface HubOfferDelivery<Principal> {
  principal: Principal;
  clientId: string;
}
export interface HubEventBatch<Principal> {
  principal: Principal;
  clientId: string;
  frames: ExecutionFrame[];
}
export type HubEventIngestResult = HubEventAcknowledgement["watermarks"];
export interface HubPluginAcknowledgement<Principal> {
  principal: Principal;
  clientId: string;
  acknowledgement: PluginSyncAcknowledgement;
}
export interface HubInventoryReport<Principal> {
  principal: Principal;
  clientId: string;
  report: InventoryReport;
}

/**
 * All methods enforce host-owned authorization for principal/clientId.
 * registerClient must reject ownership conflicts, even without a live socket.
 * connectionKey stays stable across registration and enqueueOffer; the Hub
 * cannot compare opaque principals to establish ownership.
 */
export interface HubStore<Principal> {
  registerClient(
    input: HubClientRegistration<Principal>,
  ): Promise<HubClientRecord>;
  heartbeat(input: HubHeartbeat<Principal>): Promise<void>;
  /** Return only authorized unacknowledged offers, in durable delivery order. */
  listPendingOffers(input: HubOfferDelivery<Principal>): Promise<StoredOffer[]>;
  /** Commit before resolving and deduplicate immutable command identities. */
  enqueueOffer(input: HubOfferInput<Principal>): Promise<StoredOffer>;
  /**
   * Deduplicate (executionId,eventSeq), persist frames, return contiguous stored
   * watermarks. Retire run offers on an execution's first frame (it proves the
   * client took the command); cancel offers when a status frame projects
   * phase "exited". Never acknowledge frames before durable commit.
   */
  ingestEvents(input: HubEventBatch<Principal>): Promise<HubEventIngestResult>;
  acknowledgePluginSync(
    input: HubPluginAcknowledgement<Principal>,
  ): Promise<void>;
  /** Persist the latest inventory report; ownership must be enforced here. */
  recordInventory(input: HubInventoryReport<Principal>): Promise<void>;
  /** Return the client's latest report, or null when the store has none. */
  getInventory(input: {
    principal: Principal;
    clientId: string;
  }): Promise<InventoryReport | null>;
  /**
   * Optional: return the connection key this principal owns for `clientId`,
   * or null when it does not own it.
   *
   * The Hub cannot compare opaque principals by value, so routing a downlink
   * (plugin.sync) to a live socket needs the store's ownership verdict.
   * Implement this when authorize() mints a fresh principal per request —
   * the usual shape for a multi-tenant host resolving a token. When it is
   * absent, the Hub falls back to matching the registered principal by
   * reference, which holds for hosts that hand out a stable instance.
   */
  resolveConnectionKey?(input: {
    principal: Principal;
    clientId: string;
  }): Promise<string | null>;
}
export interface AgentHubOptions<Principal> {
  authorize: HubAuthorizer<Principal>;
  store: HubStore<Principal>;
  /** Default /_agentkit/hub/v2; absolute path without trailing slash. */
  pathPrefix?: string;
  maxPayloadBytes?: number;
  /**
   * Keepalive ping period for registered connections, in milliseconds.
   * Ping frames refresh the store heartbeat (clients auto-pong; no client
   * code needed). Defaults to 30000; 0 disables keepalive.
   */
  heartbeatIntervalMs?: number;
  /**
   * Called after a client registers (first connect and every reconnect).
   * Hosts level the client up here: push the current desired plugin.sync so
   * an offline gap cannot leave versions drifted. Awaited inside
   * registration; a throw only closes that socket, never the Hub.
   */
  onClientRegistered?: (client: {
    principal: Principal;
    clientId: string;
    connectionKey: string;
  }) => Promise<void> | void;
}
export interface HubAttachOptions {
  /** Supply the application's handler; attach to a server without request handlers. */
  fallback?: (request: IncomingMessage, response: ServerResponse) => void;
  onUnknownUpgrade?: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
}
export interface AgentHub<Principal> {
  /** Attach once; the caller owns listen() and closing the HTTP server. */
  attach(server: Server, options?: HubAttachOptions): void;
  offer(input: HubOfferInput<Principal>): Promise<StoredOffer>;
  /**
   * Push desired plugin state to a connected client. Offline or unknown
   * clients reject; hosts re-push on the client's next registration.
   */
  syncPlugins(input: {
    principal: Principal;
    targetClientId: string;
    revision: string;
    plugins: PluginConfig[];
    /** Ask the client to answer with an inventory.report. */
    inventoryQuery?: boolean;
  }): Promise<{ delivered: boolean }>;
  /** Latest inventory report for a client; ownership is enforced in the store. */
  getInventory(input: {
    principal: Principal;
    clientId: string;
  }): Promise<InventoryReport | null>;
  /** Detach handlers and close Hub sockets without closing the caller's server. */
  close(): Promise<void>;
}

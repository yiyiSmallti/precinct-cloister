/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "id".
 */
export type Id = string
/**
 * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "timestamp".
 */
export type Timestamp = string
/**
 * Lowercase hex SHA-256 digest.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "sha256".
 */
export type Sha256 = string
/**
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "seconds".
 */
export type Seconds = number
/**
 * Data classification of a workspace or request. confidential is routed to organization-local models only.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "data_class".
 */
export type DataClass = 'public' | 'internal' | 'confidential'
/**
 * Cloud executor tier. standard and large are task tiers; daily hosts cloud daily-bot turn processes.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "tier".
 */
export type Tier = 'standard' | 'large' | 'daily'
/**
 * npm semver range, as accepted by dsh plugin install.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "version_range".
 */
export type VersionRange = string

export interface CloisterContractsV1SharedDefinitions {
  [k: string]: unknown
}
/**
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "cloud_environment".
 */
export interface CloudEnvironment {
  name: string
  cpu: number
  memory_gib: number
  runtime: 'index' | 'dsh' | 'codex'
  model_source?: 'organization' | 'device'
  device_channel?: string
  model: string
  effort: '' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}
/**
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "package_ref".
 */
export interface PackageRef {
  name: string
  version_range: VersionRange
}
/**
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "package_pin".
 */
export interface PackagePin {
  name: string
  version: string
}
/**
 * A content-addressed file stored in sync storage.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "file_ref".
 */
export interface FileRef {
  path: string
  sha256: Sha256
  size: number
  media_type?: string
}
/**
 * Actor identity in a Source's own vocabulary (dsh-superagent ActorRef).
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "actor_ref".
 */
export interface ActorRef {
  source: string
  id: string
  /**
   * Display name, when the Source knows it.
   */
  name?: string
}
/**
 * Thread identity (dsh-superagent ThreadRef). The rule that derives id belongs to the Source.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "thread_ref".
 */
export interface ThreadRef {
  source: string
  id: string
}
/**
 * Write-only address on a thread (dsh-superagent ChannelRef). The address format belongs to the Source.
 *
 * This interface was referenced by `CloisterContractsV1SharedDefinitions`'s JSON-Schema
 * via the `definition` "channel_ref".
 */
export interface ChannelRef {
  source: string
  thread: string
  address: {
    [k: string]: string
  }
}

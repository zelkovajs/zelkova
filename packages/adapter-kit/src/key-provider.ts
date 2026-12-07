// The contracts of a key provider. SPECS.md, section "Adapter kit", part "2. Public
// interface", states them. The system store of `@zelkovajs/core` wraps each data key
// with a key provider. The core keeps the `env` provider, and a package such as
// `@zelkovajs/key-gcp-kms` gives each other provider.

/** A key provider: it wraps and unwraps a data key with the master key in a key service. */
export interface KeyProvider {
  /** The value of `ZELKOVA_MASTER_KEY_PROVIDER`, for example `gcp-kms`. */
  readonly id: string;
  /** For example the resource name of the KMS key. The store keeps it as `data_keys.master_key_ref`. */
  readonly keyRef: string;
  wrap(dataKey: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
  /** One probe of the key service, with one attempt. */
  check?(): Promise<'ok' | 'unavailable'>;
}

/** What a key provider package exports as `keyProvider`. */
export interface KeyProviderModule {
  /** The value of `ZELKOVA_MASTER_KEY_PROVIDER`, for example `gcp-kms`. */
  readonly kind: string;
  /**
   * Makes the provider. `keyRef` is the value of the variable `setting`, for example
   * `ZELKOVA_MASTER_KEY_REF`. The messages name `setting`. The call connects to nothing.
   */
  create(settings: { keyRef: string | undefined; setting: string }): KeyProvider;
}
